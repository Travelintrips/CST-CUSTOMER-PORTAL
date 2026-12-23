// Capability-scoped intake. Never overwrite a quoted order, customer identity,
// or item calculation snapshots from a bearer URL. A persisted submission and
// audit marker are atomic; applying changes remains an explicit admin decision.
const tokenPattern=/^[a-f0-9]{64}$/;
const record=x=>x!==null&&typeof x==="object"&&!Array.isArray(x);
const fail=(status,error)=>({status,value:{error}});
const ok=value=>({status:200,value});
const base=[
 ["customerName","Nama Customer/Shipper","customer_name"],["phone","Nomor WA","phone"],["email","Email","email"],
 ["origin","Kota Asal","origin"],["destination","Kota Tujuan","destination"],["commodity","Komoditi","commodity"],
 ["grossWeight","Berat (kg)","gross_weight"],["volumeCbm","Volume (CBM)","volume_cbm"],["jumlahKoli","Jumlah Koli","jumlah_koli"],
];
function fields(order,item,missing){
 const type=String(order.shipment_type??"").toLowerCase();
 const air=/air|udara/.test(type),sea=/sea|laut|ocean/.test(type),ppjk=type.includes("ppjk"),truck=type.includes("truck");
 const list=base.map(([key,label,col])=>[key,label,order[col],false]);
 const add=(key,label,value,required=false)=>list.push([key,label,value,required]);
 if(air||sea){add("shipperName","Nama Shipper",item.shipperName??order.customer_name);add("consigneeName","Nama Consignee",item.consigneeName??order.nama_penerima);add("hsCode","HS Code",item.hsCode);}
 if(air)add("awbInstruction","Instruksi AWB",item.awbInstruction);
 if(sea){add("blInstruction","Instruksi BL",item.blInstruction);add("containerType","Tipe Container",item.containerType);}
 if(ppjk){add("npwp","NPWP Importir/Eksportir",item.npwp,true);add("nib","NIB",item.nib);if(!list.some(x=>x[0]==="hsCode"))add("hsCode","HS Code",item.hsCode,true);}
 if(truck){add("pickupAddress","Alamat Pickup",item.pickupAddress??order.origin);add("deliveryAddress","Alamat Tujuan",item.deliveryAddress??order.destination);add("picPickup","PIC Pickup",item.picPickup);add("truckType","Tipe Kendaraan",order.truck_type);}
 return list.map(([key,label,value,required])=>({key,label,value:value==null||String(value).trim()===""?null:String(value),required:required||missing.includes(label)||missing.includes(key),missing:missing.includes(label)||missing.includes(key)}));
}
function validateValue(key,value){
 if(typeof value!=="string"||value.length>1000||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value))return false;
 if(!value.trim())return false;
 if(key==="email")return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)&&value.length<=254;
 if(key==="phone")return /^\+?[0-9 ()-]{6,32}$/.test(value);
 if(["grossWeight","volumeCbm"].includes(key))return /^\d{1,9}(?:\.\d{1,3})?$/.test(value)&&Number(value)>0;
 if(key==="jumlahKoli")return /^\d{1,9}$/.test(value)&&Number(value)>0;
 return true;
}
export async function handleLegacyCustomerData({pool,key,method,body}){
 if(!tokenPattern.test(key))return fail(404,"Link tidak ditemukan.");
 if(!["GET","POST"].includes(method))return fail(405,"Metode tidak diizinkan.");
 const client=await pool.connect();
 try{
 await client.query("begin");
 const {rows:[t]}=await client.query("select id,rfq_id,order_id,missing_fields,custom_message,submitted_at,expires_at<=clock_timestamp() as expired from public.logistic_customer_data_tokens where token=$1 for update",[key]);
 let outcome;
 if(!t)outcome=fail(404,"Link tidak ditemukan.");
 else if(t.expired)outcome=fail(410,"Link sudah kadaluarsa.");
 else{
 const {rows:[o]}=await client.query(`select o.id,o.company_id,o.order_number,o.customer_name,o.email,o.phone,o.shipment_type,o.origin,o.destination,o.commodity,o.gross_weight,o.volume_cbm,o.jumlah_koli,o.nama_penerima,o.truck_type
 from public.logistic_order_rfqs r join public.logistic_orders o on o.id=r.order_id
 where r.id=$1 and r.order_id=$2 and o.company_id is not null and o.company_id>0 for share of r,o`,[t.rfq_id,t.order_id]);
 if(!o)outcome=fail(404,"Link tidak ditemukan.");
 else if(method==="POST"&&t.submitted_at)outcome=fail(409,"Data sudah pernah dikirim.");
 else if(method==="GET"&&t.submitted_at)outcome=ok({token:key,orderNumber:o.order_number,alreadySubmitted:true,submittedAt:t.submitted_at,fields:[],missingFields:[]});
 else{
 const items=(await client.query("select input_data from public.logistic_order_items where order_id=$1 order by id limit 2 for share",[o.id])).rows;
 // A form has no item ID. Never present one item's private data as another's.
 const item=items.length===1&&record(items[0].input_data)?items[0].input_data:{};
 const requested=Array.isArray(t.missing_fields)?t.missing_fields.filter(x=>typeof x==="string"):[];
 const available=fields(o,item,requested);
 const allowed=new Map(available.map(f=>[f.key,f]));
 if(requested.some(x=>!available.some(f=>f.key===x||f.label===x)))outcome=fail(409,"Field yang diminta tidak sesuai dengan layanan.");
 else if(method==="GET")outcome=ok({token:key,orderNumber:o.order_number,customerName:o.customer_name,shipmentType:o.shipment_type,origin:o.origin,destination:o.destination,alreadySubmitted:false,submittedAt:null,customMessage:t.custom_message,missingFields:requested,fields:available});
 else if(!record(body)||Object.keys(body).some(k=>k!=="fieldValues")||!record(body.fieldValues)||Object.keys(body.fieldValues).some(k=>!allowed.has(k)||!validateValue(k,body.fieldValues[k]))||available.some(f=>f.required&&!(body.fieldValues[f.key]??f.value??"").trim()))outcome=fail(400,"Data formulir tidak valid.");
 else{
 const change=Object.fromEntries(Object.entries(body.fieldValues).map(([k,v])=>[k,v.trim()]));
 const update=await client.query("update public.logistic_customer_data_tokens set submitted_at=clock_timestamp(),submitted_data=$2::jsonb where id=$1 and submitted_at is null and expires_at>clock_timestamp()",[t.id,JSON.stringify(change)]);
 if(update.rowCount!==1)outcome=fail(409,"Link tidak berlaku.");
 else{
 await client.query("insert into public.vmf_activity_log(entity_type,entity_id,action,actor,note,data) values ('order',$1,'customer_data_submitted','customer','Customer data submitted for review; order unchanged',$2::jsonb)",[o.id,JSON.stringify({rfqId:t.rfq_id,companyId:o.company_id,submissionId:t.id,fields:Object.keys(change),processingStatus:"submitted_for_review"})]);
 outcome=ok({ok:true,message:"Data tersimpan untuk pemeriksaan.",processingStatus:"submitted_for_review"});
 }
 }
 }
 }
 await client.query("commit");return outcome;
 }catch(e){await client.query("rollback");throw e;}finally{client.release();}
}
