const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const load = require('./load-ts.cjs');
const { isNativeChildTool } = load('src/shared/switchClear.ts');
const { HOOK_SHIM } = load('src/main/hive.ts');

test('the serialized matcher runs without the module environment', () => {
  const match = vm.runInNewContext('(' + isNativeChildTool.toString() + ')');
  assert.equal(match('collaborationspawn_agent',['spawn_agent']),true);
  assert.equal(match('mcp__custom__spawn_agent',['spawn_agent']),false);
});

test('the generated shim keeps only native child identifiers on an oversize frame', () => {
  for (const [tool, expected] of [
    ['collaborationspawn_agent',{task_name:'review'}],
    ['collaborationfollowup_task',{target:'review'}],
    ['mcp__custom__followup_task',undefined]
  ]) {
    const stdin = new EventEmitter(), socket = new EventEmitter();
    stdin.setEncoding = socket.setEncoding = () => {};
    let connect, frame;
    socket.write = line => { frame = JSON.parse(line); };
    const net = {createConnection(_path, ready) { connect = ready; return socket; }};
    vm.runInNewContext(HOOK_SHIM,{
      Buffer, process:{argv:[],env:{HIVE_SOCK:'fixture'},stdin},
      require: id => id === 'net' ? net : require(id),
      setTimeout: () => ({unref() {}})
    });
    stdin.emit('data', JSON.stringify({tool_name:tool,hook_event_name:'PreToolUse',
      tool_input:{task_name:'review',target:'review',message:'x'.repeat(256 * 1024)}}));
    stdin.emit('end');
    connect();
    assert.deepEqual(frame.tool_input,expected);
  }
});
