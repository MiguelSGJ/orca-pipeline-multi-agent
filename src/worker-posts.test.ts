import { assert, test } from 'orca/testing'
import { LatestPerKey } from './run-posts'

test('a burst of run changes is sent once per run, with the latest state', async () => {
  const sent: [string, number][] = []
  const queue = new LatestPerKey<[string, number]>(value => sent.push(value), 30)
  queue.push('a', ['a', 1]); queue.push('a', ['a', 2]); queue.push('b', ['b', 1]); queue.push('a', ['a', 3])
  assert.deepEqual(sent, [])
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.deepEqual(sent, [['a', 3], ['b', 1]])
  queue.push('a', ['a', 4]); queue.cancel()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.deepEqual(sent, [['a', 3], ['b', 1]])
})
