import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveBuildProvenance as resolve } from "../resolve-build-provenance.mjs";
const a="a".repeat(40), b="b".repeat(40);
test("checkout independent of stale configured marker",()=>assert.deepEqual(resolve({gitHead:a,ciSha:a,configuredRelease:b}),{artifactReleaseId:a,source:"git-head",configuredMarkerMatchesBuild:false}));
test("matching marker",()=>assert.equal(resolve({gitHead:a,configuredRelease:a}).configuredMarkerMatchesBuild,true));
test("mismatched CI and checkout rejected",()=>assert.throws(()=>resolve({gitHead:a,ciSha:b}),/does not match/));
test("CI declaration distinguished from checkout",()=>assert.equal(resolve({ciSha:a}).source,"ci-declared"));
test("configured value alone is not provenance",()=>assert.deepEqual(resolve({configuredRelease:a}),{artifactReleaseId:null,source:"unavailable",configuredMarkerMatchesBuild:null}));
test("invalid declared SHA rejected",()=>assert.throws(()=>resolve({ciSha:"unknown"}),/Invalid CI SHA/));
test("invalid checkout SHA rejected",()=>assert.throws(()=>resolve({gitHead:"unknown"}),/Invalid Git HEAD/));
test("no configuration remains unknown comparison",()=>assert.equal(resolve({gitHead:a}).configuredMarkerMatchesBuild,null));

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sourceDir = fileURLToPath(new URL("..", import.meta.url));
function prepareFixture(root) {
  for (const dir of ["scripts","server","dist/public"]) mkdirSync(path.join(root,dir),{recursive:true});
  for (const name of ["prepare-hostinger.mjs","resolve-build-provenance.mjs"])
    copyFileSync(path.join(sourceDir,name),path.join(root,"scripts",name));
  writeFileSync(path.join(root,"package.json"),JSON.stringify({type:"module",engines:{node:">=22"},dependencies:{}}));
  writeFileSync(path.join(root,"server/index.mjs"),"export const fixture = true;\n");
}
function build(root, ciSha, marker) {
  const env={...process.env,PORTAL_RELEASE_ID:marker};
  delete env.GITHUB_SHA;
  if(ciSha) env.GITHUB_SHA=ciSha;
  return spawnSync(process.execPath,[path.join(root,"scripts/prepare-hostinger.mjs")],{env,encoding:"utf8"});
}
function manifest(root) {return JSON.parse(readFileSync(path.join(root,"dist/release-provenance.json"),"utf8"));}
test("packaging fixture distinguishes build, stale marker and mismatched CI",()=>{
  const root=mkdtempSync(path.join(tmpdir(),"portal-build-fixture-"));
  try {
    prepareFixture(root);
    const git=(...args)=>execFileSync("git",["-C",root,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
    git("init","-q"); git("add","scripts","server","package.json");
    git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","-qm","Synthetic fixture");
    const head=git("rev-parse","HEAD"), stale=head===a?b:a;
    const first=build(root,head,stale);
    assert.equal(first.status,0,first.stderr);
    assert.deepEqual(manifest(root),{artifactReleaseId:head,source:"git-head",configuredMarkerMatchesBuild:false});
    const mismatch=build(root,stale,stale);
    assert.notEqual(mismatch.status,0);
    assert.match(mismatch.stderr,/CI SHA does not match checkout/);
    assert.equal(existsSync(path.join(root,"dist/release-provenance.json")),false);
    const matching=build(root,head,head);
    assert.equal(matching.status,0,matching.stderr);
    assert.equal(manifest(root).configuredMarkerMatchesBuild,true);
    const nested=path.join(root,"nested");
    prepareFixture(nested);
    const unavailable=build(nested,undefined,stale);
    assert.equal(unavailable.status,0,unavailable.stderr);
    assert.deepEqual(manifest(nested),{artifactReleaseId:null,source:"unavailable",configuredMarkerMatchesBuild:null});
  } finally {rmSync(root,{recursive:true,force:true});}
});
