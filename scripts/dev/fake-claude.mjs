#!/usr/bin/env node
// Atrapa CLI `claude` dla instancji testowej: wypisuje stream-json w kształcie
// `claude -p --output-format stream-json`, bez sieci i bez zużycia limitu konta.
//
// Sterowanie przez treść promptu (argument po `-p`), żeby dało się testować z panelu:
//   [atrapa:fail]        kod wyjścia 1
//   [atrapa:sleep=N]     przebieg trwa N sekund (np. test „Przerwij”, równoległości)
//   [atrapa:answer=...]  dokładna odpowiedź, np. [atrapa:answer=[[no-update]]]
const args = process.argv.slice(2);
const promptIndex = args.indexOf('-p');
const prompt = promptIndex >= 0 ? String(args[promptIndex + 1] ?? '') : '';

const sleepMatch = prompt.match(/\[atrapa:sleep=(\d+)\]/);
const answerMatch = prompt.match(/\[atrapa:answer=(.*?)\](?!\])/);
const shouldFail = prompt.includes('[atrapa:fail]');
const sleepSeconds = sleepMatch ? Number(sleepMatch[1]) : 1;
const answer = answerMatch ? answerMatch[1] : `[atrapa] wykonano: ${prompt.slice(0, 80)}`;
const sessionId = `atrapa-${Date.now()}`;
// Jak prawdziwe CLI: init podaje model z `--model` (test modelu per rutyna to sprawdza).
const modelIndex = args.indexOf('--model');
const model = modelIndex >= 0 ? String(args[modelIndex + 1]) : 'atrapa';

function emit(entry) {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

emit({ type: 'system', subtype: 'init', session_id: sessionId, model, tools: [] });
emit({
  type: 'assistant',
  session_id: sessionId,
  message: { model, role: 'assistant', content: [{ type: 'text', text: answer }] },
});

setTimeout(() => {
  emit({
    type: 'result',
    subtype: shouldFail ? 'error_during_execution' : 'success',
    is_error: shouldFail,
    result: answer,
    session_id: sessionId,
    duration_ms: sleepSeconds * 1000,
    num_turns: 1,
    total_cost_usd: 0,
  });
  process.exit(shouldFail ? 1 : 0);
}, sleepSeconds * 1000);
