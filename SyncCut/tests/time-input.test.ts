import test from 'node:test';import assert from 'node:assert/strict';
import {parseTimeInput,formatTimeInput} from '../src/shared/time-input';
import {formatTime} from '../src/shared/model';
test('Editable time accepts seconds and timecodes, rejects invalid and out-of-range values',()=>{
 const max=7200000000;
 for(const [text,expected] of [['1.250',1250000],['01:02.345',62345000],['1:02:03.000',3723000000],[' 0 ',0]] as const)assert.equal(parseTimeInput(text,max),expected);
 for(const text of ['','-1','1:60','1:60:00','12x','1:2:3:4','Infinity','7200.001','0.1234567'])assert.equal(parseTimeInput(text,max),null,text);
});

test('Timecodes use hours, accept Chinese colons and preserve microsecond edit precision',()=>{
 assert.equal(formatTime(3723456000),'01:02:03.456');assert.equal(formatTime(500000),'00:00:00.500');
 for(const us of [0,16667,33334,500000,3723456789]){const text=formatTimeInput(us);assert.match(text,/^\d{2,}:\d{2}:\d{2}\.\d{3,6}$/);assert.equal(parseTimeInput(text,7200000000),us)}
 assert.equal(parseTimeInput('00：02：32.333334',7200000000),152333334);assert.equal(parseTimeInput('01：60：00',7200000000),null);
});
