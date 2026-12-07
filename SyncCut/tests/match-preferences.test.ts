import test from 'node:test';import assert from 'node:assert/strict';
import {readMatchPreferences,writeMatchPreferences} from '../src/renderer/match-preferences';
import {defaultMatchSettings} from '../src/shared/match';
import {legacyBrandKey} from '../src/shared/legacy-brand';

test('Last edited matching parameters override another report and survive a new reader',()=>{
 let saved:string|null=null;const storage={getItem:()=>saved,setItem:(_key:string,value:string)=>{saved=value}};
 assert.deepEqual(readMatchPreferences(undefined,storage),{settings:defaultMatchSettings,unmatchedOnly:false});
 const historical={...defaultMatchSettings,frameSimilarity:91};assert.equal(readMatchPreferences(historical,storage).settings.frameSimilarity,91);
 const latest={settings:{frameSimilarity:98.5,segmentCoverage:87.5,maxGapUs:450000,minSegmentUs:1250000},unmatchedOnly:true};
 writeMatchPreferences(latest,storage);assert.deepEqual(readMatchPreferences(historical,storage),latest);
 const edited={...latest,settings:{...latest.settings,minSegmentUs:0},unmatchedOnly:false};writeMatchPreferences(edited,storage);assert.deepEqual(readMatchPreferences(undefined,storage),edited);
});

test('Incomplete or invalid edits preserve the last valid matching parameters',()=>{
 let saved:string|null=null;const storage={getItem:()=>saved,setItem:(_key:string,value:string)=>{saved=value}},valid={settings:{...defaultMatchSettings},unmatchedOnly:true};
 writeMatchPreferences(valid,storage);
 for(const change of [{frameSimilarity:0},{segmentCoverage:101},{maxGapUs:5000001},{minSegmentUs:-1},{frameSimilarity:NaN}]){writeMatchPreferences({...valid,settings:{...valid.settings,...change}},storage);assert.deepEqual(readMatchPreferences(undefined,storage),valid)}
 saved='invalid json';assert.deepEqual(readMatchPreferences(undefined,storage),{settings:defaultMatchSettings,unmatchedOnly:false});
 saved=JSON.stringify({settings:defaultMatchSettings,unmatchedOnly:'yes'});assert.deepEqual(readMatchPreferences(undefined,storage),{settings:defaultMatchSettings,unmatchedOnly:false});
});

test('Matching preferences saved by the previous release still load and new edits use the current key',()=>{
 const previous={settings:{...defaultMatchSettings,frameSimilarity:94},unmatchedOnly:true};
 const values=new Map([[`${legacyBrandKey}.match-preferences`,JSON.stringify(previous)]]);
 const storage={getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>{values.set(key,value)}};
 assert.deepEqual(readMatchPreferences(undefined,storage),previous);
 const current={...previous,unmatchedOnly:false};
 writeMatchPreferences(current,storage);
 assert.equal(values.get('synccut.match-preferences'),JSON.stringify(current));
 assert.deepEqual(readMatchPreferences(undefined,storage),current);
});
