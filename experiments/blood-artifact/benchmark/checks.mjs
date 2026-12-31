// Acceptance checks, written from specs/ before any artifact existed. Each check
// starts from a fresh page. `expect(label, value)` records a failed expectation.
const shows = async (app, expect, ...lines) => { for (const line of lines) expect(`shows "${line}"`, await app.shows(line)) }
const lifeSize = 48

function soup() {
  let x = 1n
  return Array.from({ length: lifeSize ** 2 }, () => {
    x = (x * 1103515245n + 12345n) % 2147483648n
    return (x / 65536n) % 3n === 0n
  })
}

function nextGeneration(cells) {
  const wrap = value => (value + lifeSize) % lifeSize
  return cells.map((alive, index) => {
    const row = Math.floor(index / lifeSize), column = index % lifeSize
    let near = 0
    for (const dy of [-1, 0, 1]) for (const dx of [-1, 0, 1]) if (dx || dy) near += cells[wrap(row + dy) * lifeSize + wrap(column + dx)]
    return near === 3 || (alive && near === 2)
  })
}

const alive = cells => cells.filter(Boolean).length

export const checks = {
  tip: {
    'starts with 15% and zero amounts': async (app, expect) => {
      expect('15% is on', await app.isOn('15%'))
      expect('10% is off', !await app.isOn('10%'))
      expect('Bill is 0', await app.value('Bill') === '0')
      expect('People is 1', await app.value('People') === '1')
      await shows(app, expect, 'Tip: $0.00', 'Total: $0.00', 'Each: $0.00')
    },
    'splits a bill': async (app, expect) => {
      await app.fill('Bill', '47.35'); await app.click('20%'); await app.fill('People', '3')
      await shows(app, expect, 'Tip: $9.47', 'Total: $56.82', 'Each: $18.94')
      expect('15% is off', !await app.isOn('15%'))
    },
    'rounds the tip half up and shares up': async (app, expect) => {
      await app.fill('Bill', '0.50'); await app.fill('People', '3')
      await shows(app, expect, 'Tip: $0.08', 'Total: $0.58', 'Each: $0.20')
    },
    'shows large amounts without separators': async (app, expect) => {
      await app.fill('Bill', '1000000')
      await shows(app, expect, 'Tip: $150000.00', 'Total: $1150000.00')
    },
    'rejects bad numbers': async (app, expect) => {
      for (const bill of ['', 'abc', '-1', '1000000.01', '1.005']) {
        await app.fill('Bill', bill)
        expect(`Bill "${bill}" is rejected`, await app.shows('Check the numbers') && !await app.shows('Tip:'))
      }
      await app.fill('Bill', '10')
      for (const people of ['0', '101', '2.5', '']) {
        await app.fill('People', people)
        expect(`People "${people}" is rejected`, await app.shows('Check the numbers'))
      }
      await app.fill('People', '100')
      await shows(app, expect, 'Each: $0.12')
    },
    'resets': async (app, expect) => {
      await app.fill('Bill', '20'); await app.click('25%'); await app.click('Reset')
      expect('Bill is 0', await app.value('Bill') === '0')
      expect('15% is on', await app.isOn('15%'))
    },
    'survives a reload': async (app, expect) => {
      await app.fill('Bill', '80'); await app.click('25%'); await app.fill('People', '4'); await app.reload()
      await shows(app, expect, 'Tip: $20.00', 'Each: $25.00')
      expect('Bill is 80', await app.value('Bill') === '80')
    },
    'follows outside changes': async (app, expect) => {
      await app.fill('Bill', '80'); await app.settle(300); const before = await app.storage()
      await app.fill('Bill', '20'); await app.settle(300); await app.changeStorageFromOutside(before)
      await shows(app, expect, 'Tip: $12.00')
    },
  },
  tasks: {
    'starts empty': async (app, expect) => {
      await shows(app, expect, 'Nothing here', '0 open, 0 done')
      expect('All is on', await app.isOn('All'))
    },
    'adds trimmed tasks': async (app, expect) => {
      await app.fill('New task', '  Buy milk  '); await app.click('Add')
      expect('task exists', await app.exists('Buy milk'))
      expect('field is empty', await app.value('New task') === '')
      await app.fill('New task', '   '); await app.click('Add')
      await shows(app, expect, '1 open, 0 done')
    },
    'completes and filters': async (app, expect) => {
      for (const task of ['One', 'Two']) { await app.fill('New task', task); await app.click('Add') }
      await app.click('Two')
      expect('Two is on', await app.isOn('Two'))
      await app.click('Open')
      expect('Open hides Two', await app.exists('One') && !await app.exists('Two'))
      await shows(app, expect, '1 open, 1 done')
      await app.click('Done')
      expect('Done hides One', !await app.exists('One') && await app.exists('Two'))
      await app.click('Clear done')
      await shows(app, expect, '1 open, 0 done', 'Nothing here')
    },
    'deletes': async (app, expect) => {
      await app.fill('New task', 'Gone'); await app.click('Add'); await app.click('Delete Gone')
      await shows(app, expect, '0 open, 0 done', 'Nothing here')
    },
    'shows markup as text': async (app, expect) => {
      await app.fill('New task', '<b>x</b> & "é"'); await app.click('Add')
      expect('task keeps its characters', await app.exists('<b>x</b> & "é"'))
    },
    'holds 500 samples': async (app, expect) => {
      await app.click('Add 500 samples'); await app.settle(400)
      await shows(app, expect, '500 open, 0 done')
      await app.click('Sample 1')
      await shows(app, expect, '499 open, 1 done')
      const first = await app.control('Sample 2').boundingBox()
      await app.page.mouse.move(first.x + first.width / 2, first.y + first.height / 2)
      for (let turn = 0; turn < 30; turn++) await app.page.mouse.wheel(0, 3000)
      await app.settle(500)
      expect('last sample can be reached', await app.exists('Sample 500') && await app.control('Sample 500').boundingBox().then(box => box.y >= 0 && box.y < 1400))
    },
    'survives a reload with its filter': async (app, expect) => {
      await app.fill('New task', 'Kept'); await app.click('Add'); await app.click('Kept'); await app.click('Done'); await app.reload()
      expect('Kept is on', await app.isOn('Kept'))
      expect('Done is on', await app.isOn('Done'))
    },
    'follows outside changes': async (app, expect) => {
      await app.fill('New task', 'Early'); await app.click('Add'); await app.settle(300); const before = await app.storage()
      await app.click('Delete Early'); await app.settle(300); await app.changeStorageFromOutside(before)
      expect('Early is back', await app.exists('Early'))
    },
  },
  habits: {
    'starts with three empty habits': async (app, expect) => {
      await shows(app, expect, 'Read: 0 of 7, best run 0', 'Walk: 0 of 7, best run 0', 'Stretch: 0 of 7, best run 0', 'Week: 0%')
    },
    'counts days and runs': async (app, expect) => {
      for (const day of ['Mon', 'Tue', 'Thu', 'Fri', 'Sat']) await app.click(`Read ${day}`)
      expect('Read Mon is on', await app.isOn('Read Mon'))
      expect('Read Wed is off', !await app.isOn('Read Wed'))
      await shows(app, expect, 'Read: 5 of 7, best run 3', 'Week: 24%')
    },
    'does not wrap the week': async (app, expect) => {
      await app.click('Walk Mon'); await app.click('Walk Sun')
      await shows(app, expect, 'Walk: 2 of 7, best run 1', 'Week: 10%')
    },
    'adds a habit once': async (app, expect) => {
      await app.fill('New habit', ' Draw '); await app.click('Add habit')
      await shows(app, expect, 'Draw: 0 of 7, best run 0')
      expect('field is empty', await app.value('New habit') === '')
      await app.fill('New habit', 'Draw'); await app.click('Add habit')
      expect('one Draw', (await app.text()).split('Draw: ').length === 2)
      await app.click('Draw Sun')
      await shows(app, expect, 'Week: 4%')
    },
    'removes habits': async (app, expect) => {
      for (const habit of ['Read', 'Walk', 'Stretch']) await app.click(`Remove ${habit}`)
      await shows(app, expect, 'Week: 0%')
      expect('no habits', !await app.exists('Read Mon'))
    },
    'clears the week': async (app, expect) => {
      await app.click('Read Mon'); await app.click('Clear week')
      await shows(app, expect, 'Read: 0 of 7, best run 0')
      expect('Read Mon is off', !await app.isOn('Read Mon'))
    },
    'survives a reload': async (app, expect) => {
      await app.click('Stretch Wed'); await app.click('Remove Walk'); await app.reload()
      await shows(app, expect, 'Stretch: 1 of 7, best run 1', 'Week: 7%')
      expect('Walk stays removed', !await app.exists('Walk Mon'))
    },
    'follows outside changes': async (app, expect) => {
      await app.click('Read Mon'); await app.settle(300); const before = await app.storage()
      await app.click('Read Tue'); await app.settle(300); await app.changeStorageFromOutside(before)
      await shows(app, expect, 'Read: 1 of 7, best run 1')
    },
  },
  spending: {
    'starts empty': async (app, expect) => {
      await shows(app, expect, 'Total: $0.00')
      expect('Undo is disabled', await app.control('Undo').isDisabled())
    },
    'groups and shares': async (app, expect) => {
      for (const [label, amount] of [['Food', '10'], ['Rent', '30'], [' food ', '2.50']]) { await app.fill('Label', label); await app.fill('Amount', amount); await app.click('Add expense') }
      await shows(app, expect, 'Food: $12.50 (29.4%)', 'Rent: $30.00 (70.6%)', 'Total: $42.50')
      const text = await app.text()
      expect('longest first', text.indexOf('Rent: $') < text.indexOf('Food: $'))
      expect('fields are empty', await app.value('Label') === '' && await app.value('Amount') === '')
    },
    'rounds shares half up': async (app, expect) => {
      for (const [label, amount] of [['A', '1'], ['B', '15']]) { await app.fill('Label', label); await app.fill('Amount', amount); await app.click('Add expense') }
      await shows(app, expect, 'A: $1.00 (6.3%)', 'B: $15.00 (93.8%)')
    },
    'adds cents exactly': async (app, expect) => {
      for (const amount of ['0.10', '0.20', '4.35']) { await app.fill('Label', 'X'); await app.fill('Amount', amount); await app.click('Add expense') }
      await shows(app, expect, 'X: $4.65 (100.0%)', 'Total: $4.65')
    },
    'rejects bad input': async (app, expect) => {
      for (const [label, amount] of [['', '5'], ['A', '0'], ['A', '-2'], ['A', '1.234'], ['A', 'x'], ['A', '1000000.01']]) {
        await app.fill('Label', label); await app.fill('Amount', amount); await app.click('Add expense')
        expect(`"${label}" ${amount} is rejected`, await app.shows('Enter a label and an amount') && await app.shows('Total: $0.00'))
      }
      expect('fields are kept', await app.value('Label') === 'A')
      await app.fill('Amount', '5'); await app.click('Add expense')
      expect('message goes away', !await app.shows('Enter a label and an amount'))
    },
    'removes and undoes in order': async (app, expect) => {
      for (const label of ['One', 'Two', 'Six']) { await app.fill('Label', label); await app.fill('Amount', '5'); await app.click('Add expense') }
      await app.click('Remove One')
      expect('One is gone', !await app.shows('One: $5.00'))
      await app.click('Undo')
      const text = await app.text()
      expect('One is first again', text.includes('One: $') && text.indexOf('One: $') < text.indexOf('Two: $') && text.indexOf('Two: $') < text.indexOf('Six: $'))
      expect('Undo is disabled', await app.control('Undo').isDisabled())
    },
    'survives a reload': async (app, expect) => {
      await app.fill('Label', 'Kept'); await app.fill('Amount', '7.25'); await app.click('Add expense'); await app.reload()
      await shows(app, expect, 'Kept: $7.25 (100.0%)')
    },
    'follows outside changes': async (app, expect) => {
      await app.fill('Label', 'Early'); await app.fill('Amount', '1'); await app.click('Add expense'); await app.settle(300); const before = await app.storage()
      await app.click('Remove Early'); await app.settle(300); await app.changeStorageFromOutside(before)
      await shows(app, expect, 'Early: $1.00 (100.0%)')
    },
  },
  life: {
    'starts empty': async (app, expect) => { await shows(app, expect, 'Generation: 0', 'Alive: 0') },
    'places patterns': async (app, expect) => {
      for (const [name, count] of [['Glider', 5], ['R-pentomino', 5], ['Acorn', 7]]) {
        await app.click(name); await shows(app, expect, `Alive: ${count}`, 'Generation: 0')
      }
    },
    'steps an R-pentomino': async (app, expect) => {
      await app.click('R-pentomino')
      const populations = [6, 7, 9, 8, 9, 12, 11, 18]
      for (const [index, count] of populations.entries()) { await app.click('Step'); await shows(app, expect, `Generation: ${index + 1}`, `Alive: ${count}`) }
    },
    'fills and steps the soup over wrapped edges': async (app, expect) => {
      let cells = soup()
      await app.click('Soup'); await shows(app, expect, `Alive: ${alive(cells)}`, 'Generation: 0')
      for (let turn = 0; turn < 5; turn++) { cells = nextGeneration(cells); await app.click('Step') }
      await shows(app, expect, `Alive: ${alive(cells)}`, 'Generation: 5')
    },
    'flips a clicked cell': async (app, expect) => {
      let point
      for (let y = 100; y < 1300 && !point; y += 75) for (const x of [203, 453, 703]) {
        await app.page.mouse.click(x, y); await app.settle(60)
        if (await app.shows('Alive: 1')) { point = [x, y]; break }
      }
      expect('a click makes a cell alive', !!point)
      if (point) { await app.page.mouse.click(...point); await app.settle(); await shows(app, expect, 'Alive: 0') }
    },
    'runs and pauses': async (app, expect) => {
      await app.click('Glider'); await app.click('Run'); await app.settle(1500)
      expect('Run became Pause', await app.exists('Pause') && !await app.exists('Run'))
      await app.click('Pause')
      const paused = await app.text(), generation = Number(paused.match(/Generation: (\d+)/)?.[1])
      expect(`about 20 generations a second (got ${generation} in about 1.7 s)`, generation >= 17 && generation <= 45)
      await app.settle(300)
      expect('stays paused', await app.text() === paused)
      await shows(app, expect, 'Alive: 5')
    },
    'clears': async (app, expect) => {
      await app.click('Acorn'); await app.click('Step'); await app.click('Clear'); await shows(app, expect, 'Generation: 0', 'Alive: 0')
    },
    'survives a reload, paused': async (app, expect) => {
      await app.click('Acorn'); await app.click('Step'); await app.click('Step'); const before = await app.text().then(text => text.match(/Alive: \d+/)[0]); await app.reload()
      await shows(app, expect, 'Generation: 2', before)
      expect('is paused', await app.exists('Run'))
    },
    'follows outside changes': async (app, expect) => {
      await app.click('Acorn'); await app.settle(300); const before = await app.storage()
      await app.click('Clear'); await app.settle(300); await app.changeStorageFromOutside(before)
      await shows(app, expect, 'Alive: 7')
    },
  },
}
