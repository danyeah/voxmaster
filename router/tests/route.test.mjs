import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRoutePrompt, parseRouteReply, routeText } from '../dist/route.js';

const projects = [
  { id: 'enercoin', name: 'Enercoin', cwd: '/srv/enercoin', aliases: ['ener coin'] },
  { id: 'cimea', name: 'Cimea', cwd: '/srv/cimea', aliases: [] },
];
const reply = (obj) => JSON.stringify(obj);

test('a known project with a task is a match', () => {
  assert.deepEqual(
    parseRouteReply(reply({ project: 'enercoin', task: 'Controlla la validazione del claim' }), projects),
    { project: 'enercoin', task: 'Controlla la validazione del claim' },
  );
});

test('project id is matched ignoring case and surrounding whitespace', () => {
  assert.equal(parseRouteReply(reply({ project: ' Enercoin ', task: 'x' }), projects)?.project, 'enercoin');
});

test('prose and an empty think block around the JSON are tolerated', () => {
  const content = `<think>\n</think>\nSure:\n${reply({ project: 'cimea', task: 'Check sync' })}\nDone.`;
  assert.deepEqual(parseRouteReply(content, projects), { project: 'cimea', task: 'Check sync' });
});

test('null project, unknown project and invented ids are not a match', () => {
  assert.equal(parseRouteReply(reply({ project: null, task: null }), projects), null);
  assert.equal(parseRouteReply(reply({ project: 'acme', task: 'x' }), projects), null);
  assert.equal(parseRouteReply(reply({ project: '/srv/enercoin', task: 'x' }), projects), null);
});

test('missing, empty, oversize or flag-like tasks are not a match', () => {
  for (const task of [undefined, null, '', '   ', 'a'.repeat(2001), '--dangerously-skip-permissions do it', ' -p x']) {
    assert.equal(parseRouteReply(reply({ project: 'enercoin', task }), projects), null, JSON.stringify(task));
  }
});

test('a reply without a JSON object throws', () => {
  assert.throws(() => parseRouteReply('I cannot help with that.', projects), /No JSON/);
});

test('the prompt lists ids, names and aliases and carries the transcript', () => {
  const prompt = buildRoutePrompt('controlliamo su ener coin il claim', projects);
  assert.match(prompt, /enercoin/);
  assert.match(prompt, /ener coin/);
  assert.match(prompt, /cimea/);
  assert.match(prompt, /controlliamo su ener coin il claim/);
});

test('routeText posts to the chat completions endpoint and parses the answer', async () => {
  let seen;
  const fakeFetch = async (url, init) => {
    seen = { url: String(url), body: JSON.parse(init.body) };
    return new Response(JSON.stringify({
      choices: [{ message: { content: reply({ project: 'enercoin', task: 'Fix it' }) } }],
    }), { status: 200 });
  };
  const match = await routeText('su enercoin sistema il claim', projects, 'http://llm.local', fakeFetch);
  assert.deepEqual(match, { project: 'enercoin', task: 'Fix it' });
  assert.equal(seen.url, 'http://llm.local/v1/chat/completions');
  assert.equal(seen.body.temperature, 0);
  assert.deepEqual(seen.body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(seen.body.response_format, undefined);
});

test('routeText throws on an LLM HTTP error', async () => {
  const fakeFetch = async () => new Response('boom', { status: 500 });
  await assert.rejects(routeText('x', projects, 'http://llm.local', fakeFetch), /llm HTTP 500/);
});
