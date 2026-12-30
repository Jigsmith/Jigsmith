import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, width, height } from './workbench-world.js';

const ids = Array.from({length:24}, (_,i) => String(i));
function settle(world, fps = 60, seconds = 2) {
  let frames = 0;
  while (world.step(1/fps)) assert.ok(++frames < fps * seconds, 'the loop must return to sleep');
}
const order = world => world.cards.map(c => c.id);
const point = (x,y,time,id=1) => ({x,y,time,id});

test('one drag opens a slot, then commits just one reversible move', () => {
  const world = new World(ids,1200,700);
  const card = world.cards[0];
  world.down({...point(200,100,0),card});
  world.move(point(580,100,32));
  assert.equal(world.drag,card);
  assert.equal(world.cards[1],card);
  assert.equal(world.cards[0].x.target, world.slot(0).x);
  assert.equal(world.step(1/60), true);
  world.move(point(960,100,48));
  assert.equal(world.up(point(960,100,49)),true);
  settle(world,30);
  assert.equal(card.x.value, world.slot(2).x);
  assert.equal(card.lift.value,0);
  assert.equal(world.undo.length,1);
  world.history(true);
  assert.deepEqual(order(world),ids);
  world.history(false);
  assert.equal(world.cards[2],card);
  settle(world,120);
});

test('a swipe over a preview pans, preserves momentum and stays bounded', () => {
  const world = new World(ids,390,620);
  const start = world.y.value;
  world.down({...point(150,400,0),touch:true,card:world.cards[0]});
  world.move(point(150,300,40));
  assert.equal(world.y.value,start-100);
  assert.ok(!world.drag);
  world.up(point(150,300,42));
  settle(world);
  assert.ok(world.y.value < start-100);
  assert.deepEqual(order(world),ids);
  world.aim(0,-1e6,1);
  settle(world);
  assert.equal(world.y.value,620-world.tableHeight/2-18);
});

test('pinch cancels a pending reorder and anchors the midpoint', () => {
  const world = new World(ids,390,620);
  world.down({...point(100,160,0),touch:true,card:world.cards[0]});
  world.lift();
  world.move(point(100,426,35));
  world.down(point(240,426,40,2));
  assert.deepEqual(order(world),ids);
  assert.ok(!world.drag);
  const y = (426-world.y.value)/world.zoom.value;
  world.move(point(310,426,50,2));
  assert.equal(world.zoom.value,1.5);
  assert.equal((426-world.y.value)/world.zoom.value,y);
  world.up(point(310,426,60,2));
  world.move(point(100,356,80));
  world.up(point(100,356,85));
  settle(world);
  assert.equal(world.undo.length,0);
});

test('reduced motion skips springs and coasting, cancel restores slots', () => {
  const world = new World(ids,390,600,true);
  const card = world.cards[0];
  world.down({...point(120,150,0),card,grip:true,touch:true});
  world.move(point(120,416,40));
  assert.equal(world.cards[1],card);
  world.cancel();
  assert.equal(world.step(1/60),false,'the final paint does not need a follow-up frame');
  assert.equal(world.step(1/60),false);
  assert.deepEqual(order(world),ids);
  assert.equal(card.tilt.value,0);
  assert.equal(card.lift.value,0);
  assert.equal(card.y.value,world.slot(0).y);
});

test('settling stops within a tenth of a screen pixel at every scale', () => {
  const world = new World(ids,390,620);
  for (const scale of [.25, .5, 1, 2.25]) {
    world.zoom.set(scale);
    const x = world.cards[0].x;
    x.value = x.target + .09/scale;
    assert.equal(world.step(1/60),false);
    assert.equal(x.value,x.target);
    x.value = x.target + .2/scale;
    assert.equal(world.step(1/60),true);
    settle(world);
    assert.equal(x.value,x.target);
  }
});

test('a stationary finger at the edge keeps scrolling even when springs stop immediately', () => {
  const world = new World(ids,390,620,true);
  const card = world.cards[0];
  world.down({...point(165,140,0),card,touch:true,grip:true});
  world.move(point(165,610,60));
  const start = world.y.value, held = world.y.value + card.y.value;
  assert.equal(world.step(1/60),true);
  assert.ok(world.y.value < start);
  assert.equal(world.y.value + card.y.value,held);
  // The camera stops at the boundary even before the finger lifts.
  settle(world,60,16);
  assert.equal(world.step(1/60),false);
  assert.equal(world.y.value,world.h - world.tableHeight/2 - 18);
  assert.equal(world.up(point(165,610,20000)),true);
  assert.equal(world.step(1/60),false);
  assert.equal(world.cards.at(-1),card);
});

test('fit keeps all sizes in view and sleeps across frame rates', () => {
  for (const [w,h] of [[320,388],[390,620],[835,890],[1280,575],[1800,900]]) {
    for (const n of [1,6,17,24]) {
      const world = new World(ids.slice(0,n),w,h);
      world.home(true);
      settle(world);
      for (const card of world.cards) {
        const x = world.x.value + card.x.value * world.zoom.value;
        const y = world.y.value + card.y.value * world.zoom.value;
        assert.ok(Math.min(x,w-x) >= width * world.zoom.value/2);
        assert.ok(Math.min(y,h-y) >= height * world.zoom.value/2);
      }
      world.home(false);
      settle(world,24);
      assert.equal(world.zoom.value,world.initial);
    }
  }
});

test('one touch stops a fling and the next tap can open the card', () => {
  const world = new World(ids,390,620);
  world.down({...point(150,410,0), touch:true});
  world.move(point(150,210,70));
  world.up(point(150,210,75));
  world.step(1/60);
  const card = world.cards[2];
  world.down({...point(150,320,90),touch:true,card});
  world.up(point(150,320,100));
  assert.equal(world.braking,true);
  assert.equal(world.moved,false);
  settle(world);
  world.down({...point(150,320,160),touch:true,card});
  world.up(point(150,320,175));
  assert.equal(world.braking,false);
  assert.equal(world.moved,false);
});

test('focus reveals the star at the edge of a magnified card', () => {
  const world = new World(ids,390,620);
  world.magnify(1.95);
  const card = world.cards[3];
  const star = {x:136,y:87,width:44,height:44};
  world.reveal(card,star);
  settle(world);
  const right = world.x.value + (card.x.value+star.x+22)*world.zoom.value;
  const bottom = world.y.value + (card.y.value+star.y+22)*world.zoom.value;
  assert.ok(right <= world.w && bottom <= world.h);
});

test('an overview of a big page never needs 24 live widgets, even on a large display', () => {
  const world = new World(ids,1920,870);
  assert.equal(world.overview,false);
  world.home(true);
  assert.equal(world.overview,true);
  settle(world);
  assert.ok(world.zoom.value > .7);
  assert.equal(world.overview,true);
  world.resize(390,620);
  assert.equal(world.zoom.value,world.fit);
  assert.equal(world.overview,true);
  world.home(false);
  settle(world);
  assert.equal(world.overview,false);
});

test('a shorter viewport and a new column count retain the visible card and chosen zoom', () => {
  const world = new World(ids,390,620);
  world.aim(world.x.value,world.y.value-2400,1);
  settle(world);
  const anchor = world.view();
  world.resize(390,568);
  assert.equal(world.view().id,anchor.id);
  assert.ok(Math.abs(world.view().y - anchor.y) < .001);
  world.magnify(1.75);
  settle(world);
  const card = world.cards.find(card => card.id === world.view().id);
  world.resize(844,270);
  assert.equal(world.columns,2);
  assert.equal(world.zoom.value,1.75);
  const x = world.x.value + card.x.value * world.zoom.value;
  const y = world.y.value + card.y.value * world.zoom.value;
  assert.ok(x > 0 && x < world.w && y > 0 && y < world.h);
  assert.equal(world.step(1/60),false);
  const restored = new World(ids,844,270,false,structuredClone(world.view()));
  assert.equal(restored.zoom.value,world.zoom.value);
  assert.ok(Math.abs(restored.y.value-world.y.value) < .001);
  const missing = new World([],844,270,false,world.view());
  assert.equal(missing.cards.length,0);
});

test('Back preserves a neighbor when opening a favorite moves it to another page', () => {
  const world = new World(ids,390,620);
  world.aim(195, -world.cards[10].y.value * 1.25 + 310, 1.25);
  settle(world);
  const saved = structuredClone(world.returnView('10'));
  assert.equal(saved.id,'10');
  const remaining = ids.filter(id => id !== '10');
  const restored = new World(remaining,390,620,false,saved);
  const neighbor = restored.cards.find(card => card.id === '9');
  const before = world.y.value + world.cards[9].y.value * world.zoom.value;
  const after = restored.y.value + neighbor.y.value * restored.zoom.value;
  assert.equal(restored.zoom.value,1.25);
  assert.ok(Math.abs(before - after) < .001);
});
