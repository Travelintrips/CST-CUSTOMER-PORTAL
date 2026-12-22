// Canonical purchase_mini_forms capability. Request/receipt submissions are intake
// records only; they do not create a PO, confirm inventory or post a journal.
const TOKEN = /^[a-f0-9]{48}$/;
const error = (status, message, extra={}) => ({status,value:{error:message,...extra}});
const result = value => ({status:200,value});
const record = x => x && typeof x==="object" && !Array.isArray(x);
const keys = (x, allowed) => record(x) && Object.keys(x).every(k=>allowed.includes(k));
const str = (x,max=500,required=false) => typeof x==="string" && x.length<=max && (!required || x.trim().length>0);
const optional = (x,max) => x===undefined || str(x,max);
const decimal = (x,max,positive=false) => {
  if (typeof x!=="string" && typeof x!=="number") return null;
  const s=String(x);
  if (!/^\d{1,13}(?:\.\d{1,6})?$/.test(s)) return null;
  const [whole,fraction=""]=s.split(".");
  const scaled=BigInt(whole)*1000000n+BigInt(fraction.padEnd(6,"0"));
  return scaled>BigInt(max)*1000000n || (positive&&scaled===0n) ? null : scaled;
};
const date = x => x===undefined || x==="" || (typeof x==="string" && /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(Date.parse(x)) && new Date(x).toISOString().slice(0,10)===x);
const selection = (x,list) => Object.fromEntries(list.filter(k=>Object.hasOwn(x,k)).map(k=>[k,x[k]]));
function receiptItems(payload) {
  const items=payload?.items;
  if (!Array.isArray(items)||!items.length||items.length>100) return null;
  if (!items.every(i=>record(i)&&str(i.name,500,true)&&str(i.unit,50,true)&&typeof i.qtyOrdered==="number"&&decimal(i.qtyOrdered,1000000000,true)!==null&&typeof i.unitCost==="number"&&decimal(i.unitCost,1000000000000)!==null)) return null;
  return items.map(i=>selection(i,["name","unit","qtyOrdered","unitCost"]));
}
function checkedSubmission(row,body) {
  if(row.form_type==="purchase_request"){
    if(!keys(body,["requesterName","department","requiredDate","notes","items"])||!str(body.requesterName,300,true)||!optional(body.department,300)||!date(body.requiredDate)||!optional(body.notes,4000)||!Array.isArray(body.items)||!body.items.length||body.items.length>100) return null;
    const ids=new Set();
    for(const i of body.items){
      if(!keys(i,["id","name","qty","unit","estimatedCost","notes"])||!str(i.id,100,true)||ids.has(i.id)||!str(i.name,500,true)||!str(i.unit,50,true)||decimal(i.qty,1000000000,true)===null||(i.estimatedCost!==""&&i.estimatedCost!==undefined&&decimal(i.estimatedCost,1000000000000)===null)||!optional(i.notes,1000)) return null;
      ids.add(i.id);
    }
    return body;
  }
  if(row.form_type==="goods_receipt"){
    const items=receiptItems(row.payload);
    if(!items||!keys(body,["receiverName","deliveryNote","notes","receiptLines"])||!str(body.receiverName,300,true)||!optional(body.deliveryNote,300)||!optional(body.notes,4000)||!Array.isArray(body.receiptLines)||body.receiptLines.length!==items.length) return null;
    const receiptLines=[];
    for(const [idx,i] of items.entries()){
      const line=body.receiptLines[idx];
      if(!keys(line,["name","unit","qtyOrdered","qtyReceived","qtyRejected","unitCost"])||line.name!==i.name||line.unit!==i.unit||line.qtyOrdered!==i.qtyOrdered||line.unitCost!==i.unitCost||typeof line.qtyReceived!=="number"||typeof line.qtyRejected!=="number") return null;
      const r=decimal(line.qtyReceived,1000000000),j=decimal(line.qtyRejected,1000000000);
      if(r===null||j===null||r+j>decimal(i.qtyOrdered,1000000000,true)) return null;
      receiptLines.push({...i,qtyReceived:line.qtyReceived,qtyRejected:line.qtyRejected});
    }
    return {...body,receiptLines};
  }
  return null;
}
export async function handleLegacyPurchaseMini({pool,key,method,body}) {
  if(!TOKEN.test(key)) return error(404,"Link tidak ditemukan.");
  if(!["GET","POST"].includes(method)) return error(405,"Metode tidak diizinkan.");
  const client=await pool.connect();
  try{
    await client.query("begin");
    const {rows:[row]}=await client.query("select token,form_type,ref_number,title,notes,target_name,currency,payload,status,submitted_at,(expires_at is not null and expires_at<=clock_timestamp()) as expired from public.purchase_mini_forms where token=$1 for update",[key]);
    let outcome;
    if(!row) outcome=error(404,"Link tidak ditemukan.");
    else if(row.expired) outcome=error(410,"Link sudah kedaluwarsa.");
    else if(!["pending","submitted"].includes(row.status)) outcome=error(409,"Status formulir tidak valid.");
    else if(row.form_type==="vendor_invoice") outcome=error(503,"Integrasi invoice vendor dan jurnal belum tersedia; tidak ada invoice atau jurnal yang diposting.");
    else if(!["purchase_request","goods_receipt"].includes(row.form_type)) outcome=error(409,"Jenis formulir tidak valid.");
    else if(row.form_type==="goods_receipt"&&!receiptItems(row.payload)) outcome=error(409,"Data item penerimaan tidak valid.");
    else if(method==="GET"){
      const payload=row.form_type==="goods_receipt"?{...selection(row.payload,["poNumber","vendorName","currency"]),items:receiptItems(row.payload)}:{};
      outcome=result({token:row.token,formType:row.form_type,refNumber:row.ref_number,title:row.title,notes:row.notes,targetName:row.target_name,status:row.status,currency:row.currency,payload});
    }else if(row.status!=="pending"||row.submitted_at) outcome=error(409,"Formulir sudah dikirim.",{alreadySubmitted:true});
    else{
      const submission=checkedSubmission(row,body);
      if(!submission) outcome=error(400,"Data formulir tidak valid.");
      else{
        const update=await client.query("update public.purchase_mini_forms set submission_data=$2::jsonb,status='submitted',submitted_at=clock_timestamp() where token=$1 and status='pending' and submitted_at is null and (expires_at is null or expires_at>clock_timestamp())",[key,JSON.stringify(submission)]);
        outcome=update.rowCount===1?result({success:true,formType:row.form_type,refNumber:row.ref_number,processingStatus:"submitted_for_review"}):error(410,"Link sudah kedaluwarsa.");
      }
    }
    await client.query("commit");
    return outcome;
  }catch(e){await client.query("rollback");throw e;}finally{client.release();}
}
