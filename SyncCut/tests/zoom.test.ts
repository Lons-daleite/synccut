import test from 'node:test';
import assert from 'node:assert/strict';
import {zoomAnchor,zoomOffset} from '../src/renderer/zoom';

test('visible playhead keeps its screen coordinate when zooming in and out',()=>{
 const anchor=zoomAnchor(158,1000,300,900,.5);
 assert.deepEqual(anchor,{fraction:.5,screen:358});
 assert.equal(zoomOffset(158,2000,anchor),800);
 assert.equal(zoomOffset(158,800,anchor),200);
});
test('offscreen playhead anchors the visible center without changing playback time',()=>{
 const anchor=zoomAnchor(158,2000,1100,900,.1);
 assert.deepEqual(anchor,{fraction:.696,screen:450});
 assert.equal(zoomOffset(158,4000,anchor),2492);
});
test('zoom out clamps at time zero and a 100 percent zoom need not reset scrolling',()=>{
 const anchor=zoomAnchor(158,2000,800,900,.5);
 assert.equal(zoomOffset(158,1000,anchor),300);
 assert.equal(zoomOffset(158,200,anchor),0);
 assert.equal(zoomOffset(158,100,anchor),0);
});
