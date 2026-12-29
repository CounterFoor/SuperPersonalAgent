/**
 * Deterministic tool policy helpers: deny rules, pre/post hooks and stop hooks.
 *
 * Every matcher is evaluated in a fixed order and never throws on a bad rule:
 * an invalid regular expression is ignored and reported as a warning.
 */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Text a rule matches against: shell_exec uses the command, others JSON args. */
export function matchTargetText(name, args) {
  if (name === 'shell_exec' && isPlainObject(args)) {
    return typeof args.command === 'string' ? args.command : '';
  }
  try {
    const json = JSON.stringify(args ?? {});
    return typeof json === 'string' ? json : String(args ?? '');
  } catch {
    return String(args ?? '');
  }
}

function compileRegex(pattern, flags = '') {
  try {
    if (pattern instanceof RegExp) {
      return { regex: new RegExp(pattern.source, flags || pattern.flags), error: null };
    }
    if (typeof pattern !== 'string') {
      return { regex: null, error: 'pattern must be a string' };
    }
    return { regex: new RegExp(pattern, typeof flags === 'string' ? flags : ''), error: null };
  } catch (err) {
    return { regex: null, error: err?.message || String(err) };
  }
}

function testRegex(regex, text) {
  try {
    regex.lastIndex = 0;
    return regex.test(String(text ?? ''));
  } catch {
    return false;
  }
}

/**
 * Evaluate `tools.denyRules`.
 * String entry: exact tool name, or (for shell_exec) a regex on the command.
 * Object entry: { id?, tool?, pattern?, flags? }, tool defaults to '*'.
 */
export function evaluateDenyRules(rules, name, args) {
  const hits = [];
  const warnings = [];
  if (!Array.isArray(rules) || rules.length === 0) {
    return { denied: false, hits, warnings };
  }
  const text = matchTargetText(name, args);
  for (let index = 0; index < rules.length; index++) {
    const raw = rules[index];
    if (typeof raw === 'string') {
      if (!raw) continue;
      if (raw === name) {
        hits.push({
          kind: 'denyRule', index, id: raw, tool: name, action: 'deny',
          reason: `deny rule "${raw}" matches tool name`,
        });
        continue;
      }
      if (name === 'shell_exec') {
        const { regex, error } = compileRegex(raw, '');
        if (error) {
          warnings.push(`denyRules[${index}]: invalid regex ignored: ${error}`);
          continue;
        }
        if (testRegex(regex, text)) {
          hits.push({
            kind: 'denyRule', index, id: raw, tool: name, action: 'deny',
            reason: `deny rule /${regex.source}/ matched command`,
          });
        }
      }
      continue;
    }
    if (!isPlainObject(raw)) {
      warnings.push(`denyRules[${index}]: invalid rule ignored`);
      continue;
    }
    const tool = typeof raw.tool === 'string' && raw.tool ? raw.tool : '*';
    if (tool !== '*' && tool !== name) continue;
    const id = typeof raw.id === 'string' && raw.id ? raw.id : `deny-rule-${index}`;
    if (raw.pattern === undefined || raw.pattern === null || raw.pattern === '') {
      hits.push({
        kind: 'denyRule', index, id, tool, action: 'deny',
        reason: `deny rule ${id} denies tool ${name}`,
      });
      continue;
    }
    const { regex, error } = compileRegex(raw.pattern, raw.flags ?? '');
    if (error) {
      warnings.push(`denyRules[${index}] (${id}): invalid regex ignored: ${error}`);
      continue;
    }
    if (testRegex(regex, text)) {
      hits.push({
        kind: 'denyRule', index, id, tool, action: 'deny',
        reason: `deny rule ${id}: /${regex.source}/ matched`,
      });
    }
  }
  return { denied: hits.length > 0, hits, warnings };
}

/**
 * Evaluate `tools.hooks.preToolUse`.
 * Actions: 'deny' rejects, 'ask' forces the approval flow. No action can loosen policy.
 */
export function evaluatePreToolUse(rules, name, args) {
  const hits = [];
  const warnings = [];
  if (!Array.isArray(rules) || rules.length === 0) {
    return { deny: false, ask: false, hits, warnings, reasons: [] };
  }
  const text = matchTargetText(name, args);
  for (let index = 0; index < rules.length; index++) {
    const raw = rules[index];
    if (!isPlainObject(raw)) {
      warnings.push(`preToolUse[${index}]: invalid rule ignored`);
      continue;
    }
    const tool = typeof raw.tool === 'string' && raw.tool ? raw.tool : '*';
    if (tool !== '*' && tool !== name) continue;
    const id = typeof raw.id === 'string' && raw.id ? raw.id : `pre-${index}`;
    if (raw.action !== 'deny' && raw.action !== 'ask') {
      if (raw.action === 'allow') {
        warnings.push(`preToolUse[${index}] (${id}): action "allow" is not supported and was ignored`);
      }
      continue;
    }
    let matched = true;
    if (raw.match !== undefined && raw.match !== null && raw.match !== '') {
      const { regex, error } = compileRegex(raw.match, raw.flags ?? '');
      if (error) {
        warnings.push(`preToolUse[${index}] (${id}): invalid regex ignored: ${error}`);
        continue;
      }
      matched = testRegex(regex, text);
    }
    if (!matched) continue;
    const reason = typeof raw.reason === 'string' && raw.reason
      ? raw.reason
      : `preToolUse hook ${id} ${raw.action}`;
    hits.push({ kind: 'preToolUse', index, id, tool, action: raw.action, reason });
  }
  return {
    deny: hits.some((h) => h.action === 'deny'),
    ask: hits.some((h) => h.action === 'ask'),
    hits,
    warnings,
    reasons: hits.map((h) => h.reason),
  };
}

/**
 * Evaluate `tools.hooks.postToolUse` against a tool result.
 * Actions: 'deny' turns the result into a failure, 'flag' appends meta.hookFlags.
 */
export function evaluatePostToolUse(rules, name, args, result) {
  const hits = [];
  const flags = [];
  const warnings = [];
  let denyReason = null;
  if (!Array.isArray(rules) || rules.length === 0) {
    return { deny: false, reason: null, hits, flags, warnings };
  }
  const parts = [];
  if (result && typeof result.output === 'string') parts.push(result.output);
  if (result && typeof result.error === 'string') parts.push(result.error);
  if (result && typeof result.stdout === 'string') parts.push(result.stdout);
  const text = parts.join('\n');
  for (let index = 0; index < rules.length; index++) {
    const raw = rules[index];
    if (!isPlainObject(raw)) {
      warnings.push(`postToolUse[${index}]: invalid rule ignored`);
      continue;
    }
    const tool = typeof raw.tool === 'string' && raw.tool ? raw.tool : '*';
    if (tool !== '*' && tool !== name) continue;
    const id = typeof raw.id === 'string' && raw.id ? raw.id : `post-${index}`;
    if (raw.action !== 'deny' && raw.action !== 'flag') continue;
    let matched = true;
    if (raw.match !== undefined && raw.match !== null && raw.match !== '') {
      const { regex, error } = compileRegex(raw.match, raw.flags ?? '');
      if (error) {
        warnings.push(`postToolUse[${index}] (${id}): invalid regex ignored: ${error}`);
        continue;
      }
      matched = testRegex(regex, text);
    }
    if (!matched) continue;
    const reason = typeof raw.reason === 'string' && raw.reason
      ? raw.reason
      : `postToolUse hook ${id} ${raw.action}`;
    const hit = { kind: 'postToolUse', index, id, tool, action: raw.action, reason };
    hits.push(hit);
    if (raw.action === 'deny') {
      if (denyReason === null) denyReason = reason;
    } else if (raw.action === 'flag') {
      flags.push(`postToolUse:${id}: ${reason}`);
    }
  }
  return { deny: denyReason !== null, reason: denyReason, hits, flags, warnings };
}

/**
 * Evaluate `tools.hooks.stop` against the final answer.
 * 'deny' blocks (returns the reason); 'warn' only records a hit.
 */
export function evaluateStopHooks(rules, text) {
  const hits = [];
  const reasons = [];
  const warnings = [];
  if (!Array.isArray(rules) || rules.length === 0) {
    return { blocked: false, reasons, hits, warnings };
  }
  const input = typeof text === 'string' ? text : String(text ?? '');
  for (let index = 0; index < rules.length; index++) {
    const raw = rules[index];
    if (!isPlainObject(raw)) {
      warnings.push(`stop[${index}]: invalid rule ignored`);
      continue;
    }
    const id = typeof raw.id === 'string' && raw.id ? raw.id : `stop-${index}`;
    if (raw.action !== 'deny' && raw.action !== 'warn') continue;
    let matched = true;
    if (raw.match !== undefined && raw.match !== null && raw.match !== '') {
      const { regex, error } = compileRegex(raw.match, raw.flags ?? '');
      if (error) {
        warnings.push(`stop[${index}] (${id}): invalid regex ignored: ${error}`);
        continue;
      }
      matched = testRegex(regex, input);
    }
    if (!matched) continue;
    const reason = typeof raw.reason === 'string' && raw.reason
      ? raw.reason
      : `stop hook ${id} ${raw.action}`;
    hits.push({ kind: 'stop', index, id, action: raw.action, reason });
    if (raw.action === 'deny') reasons.push(reason);
  }
  return { blocked: reasons.length > 0, reasons, hits, warnings };
}
