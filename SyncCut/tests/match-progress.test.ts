import test from 'node:test';import assert from 'node:assert/strict';
import {matchPercent,type MatchTask} from '../src/shared/match';
test('Matching percentage does not complete before report acceptance and supports old tasks',()=>{
 const task:MatchTask={id:'test',projectId:'project',revision:0,status:'running',stage:'step1',completed:0,total:4,message:'',resumable:false,logPath:''};
 assert.equal(matchPercent({...task,progress:24.9}),24);
 assert.equal(matchPercent({...task,progress:100,completed:4}),99);
 assert.equal(matchPercent({...task,status:'failed',progress:98}),98);
 assert.equal(matchPercent({...task,status:'cancelled',progress:28}),28);
 assert.equal(matchPercent({...task,completed:2}),47);
 assert.equal(matchPercent({...task,status:'completed',progress:99}),100);
});
