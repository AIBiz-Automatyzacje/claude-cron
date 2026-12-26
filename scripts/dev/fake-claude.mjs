#!/usr/bin/env node
// Atrapa CLI `claude` dla instancji testowej: wypisuje stream-json w kształcie
// `claude -p --output-format stream-json`, bez sieci i bez zużycia limitu konta.
//
// Sterowanie przez treść promptu (argument po `-p`), żeby dało się testować z panelu:
//   [atrapa:fail]        kod wyjścia 1
//   [atrapa:sleep=N]     przebieg trwa N sekund (np. test „Przerwij”, równoległości)
//   [atrapa:answer=...]  dokładna odpowiedź, np. [atrapa:answer=[[no-update]]]
//   [atrapa:tokens=W,Z]  tokeny wejścia i wyjścia w linii result (domyślnie 1200,300)
//   [atrapa:limit=N]     limit konta: odrzucenie z resetem za N sekund, kod wyjścia 1
//   [atrapa:denied=X]    odmowa użycia narzędzia X w linii result
// Z `--resume <sesja>` odpowiada „wznowiono <sesja>” (test wznowienia po limicie).
const args = process.argv.slice(2);
const promptIndex = args.indexOf('-p');
const prompt = promptIndex >= 0 ? String(args[promptIndex + 1] ?? '') : '';

const resumeIndex = args.indexOf('--resume');
const resumed = resumeIndex >= 0 ? String(args[resumeIndex + 1]) : null;
const sleepMatch = prompt.match(/\[atrapa:sleep=(\d+)\]/);
const answerMatch = prompt.match(/\[atrapa:answer=(.*?)\](?!\])/);
const shouldFail = prompt.includes('[atrapa:fail]');
const tokensMatch = prompt.match(/\[atrapa:tokens=(\d+),(\d+)\]/);
const [inputTokens, outputTokens] = tokensMatch ? [Number(tokensMatch[1]), Number(tokensMatch[2])] : [1200, 300];
const sleepSeconds = sleepMatch ? Number(sleepMatch[1]) : 1;
const answer = resumed ? `[atrapa] wznowiono ${resumed}` : answerMatch ? answerMatch[1] : `[atrapa] wykonano: ${prompt.slice(0, 80)}`;
const sessionId = resumed || `atrapa-${Date.now()}`;
const deniedMatch = prompt.match(/\[atrapa:denied=(\w+)\]/);
const limitMatch = prompt.match(/\[atrapa:limit=(\d+)\]/);
// Jak prawdziwe CLI: init podaje model z `--model` (test modelu per rutyna to sprawdza).
const modelIndex = args.indexOf('--model');
const model = modelIndex >= 0 ? String(args[modelIndex + 1]) : 'atrapa';

function emit(entry) {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

// Tryb i zestaw narzędzi jak w prawdziwym CLI (test pola allowed_tools).
const toolsIndex = args.indexOf('--tools');
const tools = toolsIndex >= 0 ? String(args[toolsIndex + 1]).split(',').filter(Boolean) : [];
const modeIndex = args.indexOf('--permission-mode');
const permissionMode = modeIndex >= 0 ? args[modeIndex + 1] : args.includes('--dangerously-skip-permissions') ? 'bypassPermissions' : 'default';
emit({ type: 'system', subtype: 'init', session_id: sessionId, model, tools, permissionMode });
// Odczyt okna jak w prawdziwym CLI: każdy przebieg podaje wykorzystanie 5 h.
emit({ type: 'rate_limit_event', session_id: sessionId, rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.42 } });
if (limitMatch) {
  const resetsAt = Math.floor(Date.now() / 1000) + Number(limitMatch[1]);
  emit({ type: 'rate_limit_event', session_id: sessionId, rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } });
  emit({ type: 'assistant', session_id: sessionId, error: 'rate_limit', message: { model, role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit" }] } });
  emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: "You've hit your session limit", session_id: sessionId });
  process.exit(1);
}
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
    permission_denials: deniedMatch ? [{ tool_name: deniedMatch[1] }] : [],
    duration_ms: sleepSeconds * 1000,
    num_turns: 1,
    total_cost_usd: 0,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    modelUsage: { [model]: { inputTokens, outputTokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
  });
  process.exit(shouldFail ? 1 : 0);
}, sleepSeconds * 1000);
