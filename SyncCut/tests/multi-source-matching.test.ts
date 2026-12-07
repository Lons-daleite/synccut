import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

test('Multi-source retrieval and interval quality regressions', {timeout:120000}, async()=>{
 const result=await promisify(execFile)('../runtime/python/python.exe',['tests/multi-source-matching.py'],{windowsHide:true,timeout:110000,env:{...process.env,PYTHONIOENCODING:'utf-8',PYTHONDONTWRITEBYTECODE:'1'}});
 const summary=JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!);
 assert.equal(summary.success,true);assert.equal(summary.tests.length,10);
 assert.ok(summary.tests.includes('Scoped matching respects adopted-range barriers and 1x timing'));
 assert.equal(summary.continuousCases.length,5);
});
