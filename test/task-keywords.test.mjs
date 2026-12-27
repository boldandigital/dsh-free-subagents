import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskOf } from '../lib/router.js';

const classify = text => taskOf({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] });
const cases = [["Fix the bug in src/router.js","coding"],["Please review the pull request diff","coding"],["refactor this typescript component and write unit tests","coding"],["分析代码报错并修复登录脚本","coding"],["审查一下这个仓库的改动","coding"],["Summarize this file change and fix router.js","coding"],["提取代码并重构这个模块","coding"],["Prove the correctness of this theorem","reasoning"],["Compare the architectural trade-offs and design decisions","reasoning"],["分析根因并证明这个结论","reasoning"],["调研并对比相关文献引用","research"],["Research the literature and compare sources","research"],["Extract the JSON fields into a short list","quick"],["把这段文本按格式分类，提取关键词","quick"],["Summarize the following text briefly","quick"],["Explain quantum entanglement to a beginner","general"],["帮我想一个周末去景德镇玩的安排","general"]];

for (const [text, expected] of cases) {
  test(`taskOf(${JSON.stringify(text)}) -> ${expected}`, () => {
    assert.equal(classify(text), expected);
  });
}

test('taskOf ignores the legacy "Your parent agent id is" host block', () => {
  const result = taskOf({ messages: [{ role: 'user', content: [
    { type: 'text', text: 'Extract the date from this sentence.' },
    { type: 'text', text: 'Your parent agent id is root. Reasoning and architecture notes go here.' },
  ] }] });
  assert.equal(result, 'quick');
});

test('taskOf ignores the newer "Your final answer is delivered automatically" host block', () => {
  const result = taskOf({ messages: [{ role: 'user', content: [
    { type: 'text', text: '把这段话提取成三个要点。' },
    { type: 'text', text: 'Your final answer is delivered automatically, reasoning and repository code aside.' },
  ] }] });
  assert.equal(result, 'quick');
});

test('taskOf ignores boilerplate source blocks', () => {
  const result = taskOf({ messages: [
    { role: 'user', source: { kind: "runtime-context" }, content: [{ type: 'text', text: 'debug python repository code bug' }] },
    { role: 'user', content: [{ type: 'text', text: 'classify and format these tags briefly' }] },
  ] });
  assert.equal(result, 'quick');
});
