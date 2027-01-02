/**
 * The process of one `code` script. The script is never given to V8: TypeScript only parses it and
 * the small interpreter below walks the tree. A script value is a primitive, an array, a plain
 * object or a `Fn` made here, so no host object or function is reachable from it. The only way out
 * is a message asking the parent to run a tool, and the parent gates it like any other call.
 * The parent kills the process on a timeout; its memory is capped and it has no environment.
 */
import ts from "typescript";

const MAX_STEPS = 2_000_000;
const MAX_DEPTH = 200;
const MAX_ITEMS = 100_000;

/** The only callable value. */
class Fn {
  constructor(readonly call: (args: any[]) => any) {}
}
class Thrown { constructor(readonly value: any) {} }
/** Limits end the script; `try` cannot hold them. */
class Limit extends Error {}
class Jump { constructor(readonly kind: "break" | "continue" | "return", readonly value?: any) {} }

type Slot = { v: any; fixed?: boolean };
class Scope {
  vars = new Map<string, Slot>();
  constructor(readonly up?: Scope) {}
  find(name: string): Slot | undefined { return this.vars.get(name) ?? this.up?.find(name); }
}

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
let steps = 0;
let depth = 0;

const isPlain = (v: any) => v !== null && typeof v === "object" && !(v instanceof Fn);
function keyOf(k: any) {
  if (typeof k !== "string" && typeof k !== "number") throw new Error("a property name must be text or a number");
  const key = String(k);
  if (FORBIDDEN.has(key)) throw new Error(`property ${key} is not available in scripts`);
  return key;
}
const fn = (f: Function) => {
  if (!(f instanceof Fn)) throw new Error("a function was expected");
  return f;
};
const sized = (n: number) => {
  if (!(n <= MAX_ITEMS)) throw new Limit(`more than ${MAX_ITEMS} items`);
  return n;
};
const list = (v: any): any[] => {
  if (Array.isArray(v)) { sized(v.length); return v; }
  if (typeof v === "string") { sized(v.length); return [...v]; }
  throw new Error("only arrays and strings can be iterated");
};

const STRING = new Set(["slice", "substring", "split", "trim", "trimStart", "trimEnd", "startsWith", "endsWith", "includes", "indexOf", "lastIndexOf", "replace", "replaceAll", "toUpperCase", "toLowerCase", "padStart", "padEnd", "repeat", "charAt", "charCodeAt", "concat", "at", "localeCompare", "toString"]);
const NUMBER = new Set(["toFixed", "toString", "toPrecision"]);
const ARRAY = new Set(["push", "pop", "shift", "unshift", "slice", "splice", "concat", "join", "includes", "indexOf", "lastIndexOf", "reverse", "flat", "at", "toString"]);

async function sort(a: any[], by?: Fn): Promise<any[]> {
  if (a.length < 2) return a;
  const mid = a.length >> 1;
  const left = await sort(a.slice(0, mid), by);
  const right = await sort(a.slice(mid), by);
  const out: any[] = [];
  let i = 0, j = 0;
  while (i < left.length && j < right.length) {
    const after = by ? Number(await by.call([left[i], right[j]])) > 0 : String(left[i]) > String(right[j]);
    out.push(after ? right[j++] : left[i++]);
  }
  return out.concat(left.slice(i), right.slice(j));
}

/** Array methods that take a function, which may call tools: one item at a time. */
const HIGHER: Record<string, (a: any[], f: Fn, args: any[]) => any> = {
  async map(a, f) { const out = []; for (let i = 0; i < a.length; i++) out.push(await f.call([a[i], i, a])); return out; },
  async flatMap(a, f) { return (await HIGHER.map(a, f, [])).flat(); },
  async forEach(a, f) { await HIGHER.map(a, f, []); },
  async filter(a, f) { const keep = await HIGHER.map(a, f, []); return a.filter((_, i) => keep[i]); },
  async find(a, f) { for (let i = 0; i < a.length; i++) if (await f.call([a[i], i, a])) return a[i]; },
  async findIndex(a, f) { for (let i = 0; i < a.length; i++) if (await f.call([a[i], i, a])) return i; return -1; },
  async some(a, f) { return (await HIGHER.findIndex(a, f, [])) >= 0; },
  async every(a, f) { for (let i = 0; i < a.length; i++) if (!(await f.call([a[i], i, a]))) return false; return true; },
  async reduce(a, f, args) {
    let i = args.length > 1 ? 0 : 1;
    if (args.length < 2 && !a.length) throw new Error("reduce of an empty array with no start value");
    let total = args.length > 1 ? args[1] : a[0];
    for (; i < a.length; i++) total = await f.call([total, a[i], i, a]);
    return total;
  },
};

function get(obj: any, name: any): any {
  if (obj === null || obj === undefined) throw new Error(`cannot read ${String(name)} of ${obj}`);
  const key = keyOf(name);
  if (typeof obj === "string" || Array.isArray(obj)) {
    if (key === "length") return obj.length;
    if (/^\d+$/.test(key)) return obj[Number(key)];
    if (Array.isArray(obj)) {
      if (Object.hasOwn(HIGHER, key)) return new Fn((args) => HIGHER[key](obj, fn(args[0]), args));
      if (key === "sort") return new Fn(async (args) => {
        const sorted = await sort([...obj], args[0] === undefined ? undefined : fn(args[0]));
        for (let i = 0; i < sorted.length; i++) obj[i] = sorted[i];
        return obj;
      });
      if (ARRAY.has(key)) return new Fn((args) => {
        sized(obj.length + args.reduce((n: number, a: any) => n + (Array.isArray(a) ? a.length : 1), 0));
        return (Array.prototype as any)[key].apply(obj, args);
      });
    } else if (STRING.has(key)) return new Fn((args) => {
      if (key === "split") sized((args[0] === "" ? obj.length : obj.split(String(args[0])).length));
      // A replacement is text, never a pattern or a function.
      if (key === "replace" || key === "replaceAll") return (obj as any)[key](String(args[0]), () => String(args[1]));
      return (String.prototype as any)[key].apply(obj, args);
    });
    return undefined;
  }
  if (typeof obj === "number") return NUMBER.has(key) ? new Fn((args) => (Number.prototype as any)[key].apply(obj, args)) : undefined;
  return isPlain(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function set(obj: any, name: any, value: any) {
  const key = keyOf(name);
  if (Array.isArray(obj)) {
    if (!/^\d+$/.test(key)) throw new Error("only numbered items of an array can be set");
    sized(Number(key));
  } else if (!isPlain(obj) || Object.isFrozen(obj)) throw new Error(`cannot set ${key} here`);
  (obj as any)[key] = value;
  return value;
}

const K = ts.SyntaxKind;
const BINARY: Record<number, (a: any, b: any) => any> = {
  [K.PlusToken]: (a, b) => a + b, [K.MinusToken]: (a, b) => a - b, [K.AsteriskToken]: (a, b) => a * b,
  [K.SlashToken]: (a, b) => a / b, [K.PercentToken]: (a, b) => a % b, [K.AsteriskAsteriskToken]: (a, b) => a ** b,
  [K.EqualsEqualsToken]: (a, b) => a == b, [K.ExclamationEqualsToken]: (a, b) => a != b,
  [K.EqualsEqualsEqualsToken]: (a, b) => a === b, [K.ExclamationEqualsEqualsToken]: (a, b) => a !== b,
  [K.LessThanToken]: (a, b) => a < b, [K.LessThanEqualsToken]: (a, b) => a <= b,
  [K.GreaterThanToken]: (a, b) => a > b, [K.GreaterThanEqualsToken]: (a, b) => a >= b,
  [K.InKeyword]: (a, b) => isPlain(b) && Object.hasOwn(b, keyOf(a)),
};
const COMPOUND: Record<number, ts.SyntaxKind> = {
  [K.PlusEqualsToken]: K.PlusToken, [K.MinusEqualsToken]: K.MinusToken, [K.AsteriskEqualsToken]: K.AsteriskToken,
  [K.SlashEqualsToken]: K.SlashToken, [K.PercentEqualsToken]: K.PercentToken,
};
const LOGICAL = new Set([K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken]);
const goesOn = (op: ts.SyntaxKind, left: any) => (op === K.AmpersandAmpersandToken ? !!left : op === K.BarBarToken ? !left : left === null || left === undefined);

const unsupported = (node: ts.Node): never => { throw new Limit(`not supported in scripts: ${ts.SyntaxKind[node.kind]} (${node.getText().slice(0, 60)})`); };
const tick = () => { if (++steps > MAX_STEPS) throw new Limit(`more than ${MAX_STEPS} steps`); };

/** A name being declared, possibly taken apart. */
async function bind(name: ts.BindingName, value: any, scope: Scope, fixed = false) {
  if (ts.isIdentifier(name)) { scope.vars.set(name.text, { v: value, fixed }); return; }
  const array = ts.isArrayBindingPattern(name);
  const items = array ? list(value) : [];
  const taken: string[] = [];
  for (let i = 0; i < name.elements.length; i++) {
    const el = name.elements[i];
    if (ts.isOmittedExpression(el)) continue;
    let part: any;
    if (array) part = el.dotDotDotToken ? items.slice(i) : items[i];
    else if (el.dotDotDotToken) part = Object.fromEntries(Object.entries(value ?? {}).filter(([k]) => !taken.includes(k)));
    else {
      const key = el.propertyName ?? el.name;
      if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) unsupported(el);
      const text = (key as ts.Identifier).text;
      taken.push(text);
      part = get(value, text);
    }
    if (part === undefined && el.initializer) part = await ev(el.initializer, scope);
    await bind(el.name, part, scope, fixed);
  }
}

function closure(node: ts.FunctionLikeDeclaration, scope: Scope) {
  return new Fn(async (args) => {
    if (++depth > MAX_DEPTH) throw new Limit(`calls nested deeper than ${MAX_DEPTH}`);
    try {
      const inner = new Scope(scope);
      for (let i = 0; i < node.parameters.length; i++) {
        const p = node.parameters[i];
        let value = p.dotDotDotToken ? args.slice(i) : args[i];
        if (value === undefined && p.initializer) value = await ev(p.initializer, inner);
        await bind(p.name, value, inner);
      }
      const body = node.body!;
      if (!ts.isBlock(body)) return await ev(body as ts.Expression, inner);
      try { await block(body.statements, inner); }
      catch (e) { if (e instanceof Jump && e.kind === "return") return e.value; throw e; }
    } finally {
      depth--;
    }
  });
}

async function args(nodes: ts.NodeArray<ts.Expression> | undefined, scope: Scope) {
  const out: any[] = [];
  for (const a of nodes ?? []) {
    if (ts.isSpreadElement(a)) for (const v of list(await ev(a.expression, scope))) out.push(v);
    else out.push(await ev(a, scope));
    sized(out.length);
  }
  return out;
}

/** Where an assignment writes. */
async function place(node: ts.Expression, scope: Scope): Promise<{ read(): any; write(v: any): any }> {
  if (ts.isIdentifier(node)) {
    const slot = scope.find(node.text);
    if (!slot) throw new Error(`${node.text} is not defined`);
    return { read: () => slot.v, write: (v) => { if (slot.fixed) throw new Error(`${node.text} is a constant`); return (slot.v = v); } };
  }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const obj = await ev(node.expression, scope);
    const key = ts.isPropertyAccessExpression(node) ? node.name.text : await ev(node.argumentExpression, scope);
    return { read: () => get(obj, key), write: (v) => set(obj, key, v) };
  }
  return unsupported(node);
}

async function ev(node: ts.Expression, scope: Scope): Promise<any> {
  tick();
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const s of node.templateSpans) out += String(await ev(s.expression, scope)) + s.literal.text;
    return out;
  }
  if (node.kind === K.TrueKeyword) return true;
  if (node.kind === K.FalseKeyword) return false;
  if (node.kind === K.NullKeyword) return null;
  if (ts.isIdentifier(node)) {
    if (node.text === "undefined") return undefined;
    const slot = scope.find(node.text);
    if (!slot) throw new Error(`${node.text} is not defined`);
    return slot.v;
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) return ev(node.expression, scope);
  // Tool calls already wait for their result.
  if (ts.isAwaitExpression(node)) return ev(node.expression, scope);
  if (ts.isArrayLiteralExpression(node)) return args(node.elements, scope);
  if (ts.isObjectLiteralExpression(node)) {
    const out: Record<string, any> = {};
    for (const p of node.properties) {
      if (ts.isSpreadAssignment(p)) {
        const from = await ev(p.expression, scope);
        if (isPlain(from)) for (const [k, v] of Object.entries(from)) set(out, k, v);
      } else if (ts.isShorthandPropertyAssignment(p)) set(out, p.name.text, await ev(p.name, scope));
      else if (ts.isPropertyAssignment(p)) {
        const key = ts.isComputedPropertyName(p.name) ? await ev(p.name.expression, scope) : (p.name as ts.Identifier).text;
        set(out, key, await ev(p.initializer, scope));
      } else unsupported(p);
    }
    return out;
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return closure(node, scope);
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const obj = await ev(node.expression, scope);
    if ((obj === null || obj === undefined) && node.flags & ts.NodeFlags.OptionalChain) return undefined;
    return get(obj, ts.isPropertyAccessExpression(node) ? node.name.text : await ev(node.argumentExpression, scope));
  }
  if (ts.isCallExpression(node)) {
    const callee = await ev(node.expression, scope);
    if ((callee === null || callee === undefined) && node.flags & ts.NodeFlags.OptionalChain) return undefined;
    if (!(callee instanceof Fn)) throw new Error(`${node.expression.getText().slice(0, 60)} is not a function`);
    return await callee.call(await args(node.arguments, scope));
  }
  if (ts.isNewExpression(node)) {
    if (node.expression.getText() !== "Error") unsupported(node);
    return { name: "Error", message: String((await args(node.arguments, scope))[0] ?? "") };
  }
  if (ts.isConditionalExpression(node)) return ev((await ev(node.condition, scope)) ? node.whenTrue : node.whenFalse, scope);
  if (ts.isTypeOfExpression(node)) {
    if (ts.isIdentifier(node.expression) && !scope.find(node.expression.text)) return "undefined";
    const v = await ev(node.expression, scope);
    return v instanceof Fn ? "function" : typeof v;
  }
  if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
    if (node.operator === K.PlusPlusToken || node.operator === K.MinusMinusToken) {
      const at = await place(node.operand, scope);
      const old = Number(at.read());
      const next = at.write(old + (node.operator === K.PlusPlusToken ? 1 : -1));
      return ts.isPostfixUnaryExpression(node) ? old : next;
    }
    const v = await ev(node.operand, scope);
    if (node.operator === K.ExclamationToken) return !v;
    if (node.operator === K.MinusToken) return -v;
    if (node.operator === K.PlusToken) return Number(v);
    return unsupported(node);
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === K.EqualsToken) return (await place(node.left, scope)).write(await ev(node.right, scope));
    if (op in COMPOUND) {
      const at = await place(node.left, scope);
      return at.write(BINARY[COMPOUND[op]](at.read(), await ev(node.right, scope)));
    }
    const left = await ev(node.left, scope);
    if (LOGICAL.has(op)) return goesOn(op, left) ? ev(node.right, scope) : left;
    if (op === K.CommaToken) return ev(node.right, scope);
    return BINARY[op] ? BINARY[op](left, await ev(node.right, scope)) : unsupported(node);
  }
  return unsupported(node);
}

async function declare(decls: ts.VariableDeclarationList, scope: Scope) {
  const fixed = !!(decls.flags & ts.NodeFlags.Const);
  for (const d of decls.declarations) await bind(d.name, d.initializer ? await ev(d.initializer, scope) : undefined, scope, fixed);
}

async function block(statements: ts.NodeArray<ts.Statement>, scope: Scope) {
  for (const s of statements) if (ts.isFunctionDeclaration(s) && s.name) scope.vars.set(s.name.text, { v: closure(s, scope) });
  for (const s of statements) await run(s, scope);
}

/** One turn of a loop; false ends it. */
async function body(statement: ts.Statement, scope: Scope) {
  tick();
  try { await run(statement, scope); }
  catch (e) {
    if (!(e instanceof Jump) || e.kind === "return") throw e;
    return e.kind === "continue";
  }
  return true;
}

async function run(node: ts.Statement, scope: Scope): Promise<void> {
  tick();
  if (ts.isExpressionStatement(node)) { await ev(node.expression, scope); return; }
  if (ts.isVariableStatement(node)) return declare(node.declarationList, scope);
  if (ts.isFunctionDeclaration(node) || ts.isEmptyStatement(node)) return;
  if (ts.isBlock(node)) return block(node.statements, new Scope(scope));
  if (ts.isReturnStatement(node)) throw new Jump("return", node.expression ? await ev(node.expression, scope) : undefined);
  if ((ts.isBreakStatement(node) || ts.isContinueStatement(node)) && !node.label) throw new Jump(ts.isBreakStatement(node) ? "break" : "continue");
  if (ts.isThrowStatement(node)) throw new Thrown(await ev(node.expression, scope));
  if (ts.isIfStatement(node)) {
    if (await ev(node.expression, scope)) return run(node.thenStatement, scope);
    if (node.elseStatement) await run(node.elseStatement, scope);
    return;
  }
  if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
    if (!ts.isVariableDeclarationList(node.initializer)) unsupported(node);
    const decl = (node.initializer as ts.VariableDeclarationList).declarations[0];
    const over = await ev(node.expression, scope);
    for (const item of ts.isForOfStatement(node) ? list(over) : Object.keys(over ?? {})) {
      const inner = new Scope(scope);
      await bind(decl.name, item, inner);
      if (!(await body(node.statement, inner))) break;
    }
    return;
  }
  if (ts.isForStatement(node)) {
    const outer = new Scope(scope);
    if (node.initializer) {
      if (ts.isVariableDeclarationList(node.initializer)) await declare(node.initializer, outer);
      else await ev(node.initializer, outer);
    }
    let round = outer;
    while (!node.condition || (await ev(node.condition, round))) {
      if (!(await body(node.statement, round))) break;
      // Each round has its own variables, as `let` does.
      const next = new Scope(scope);
      for (const [k, s] of round.vars) next.vars.set(k, { ...s });
      round = next;
      if (node.incrementor) await ev(node.incrementor, round);
    }
    return;
  }
  if (ts.isWhileStatement(node)) {
    while (await ev(node.expression, scope)) if (!(await body(node.statement, scope))) break;
    return;
  }
  if (ts.isDoStatement(node)) {
    do { if (!(await body(node.statement, scope))) break; } while (await ev(node.expression, scope));
    return;
  }
  if (ts.isSwitchStatement(node)) {
    const value = await ev(node.expression, scope);
    const inner = new Scope(scope);
    const clauses = node.caseBlock.clauses;
    let from = -1;
    for (let i = 0; i < clauses.length && from < 0; i++) {
      const c = clauses[i];
      if (ts.isCaseClause(c) && (await ev(c.expression, inner)) === value) from = i;
    }
    if (from < 0) from = clauses.findIndex((c) => ts.isDefaultClause(c));
    try { if (from >= 0) for (const c of clauses.slice(from)) await block(c.statements, inner); }
    catch (e) { if (!(e instanceof Jump) || e.kind !== "break") throw e; }
    return;
  }
  if (ts.isTryStatement(node)) {
    try { await block(node.tryBlock.statements, new Scope(scope)); }
    catch (e) {
      if (e instanceof Jump || e instanceof Limit || !node.catchClause) throw e;
      const inner = new Scope(scope);
      const name = node.catchClause.variableDeclaration?.name;
      if (name) await bind(name, errorValue(e), inner);
      await block(node.catchClause.block.statements, inner);
    } finally {
      if (node.finallyBlock) await block(node.finallyBlock.statements, new Scope(scope));
    }
    return;
  }
  unsupported(node);
}

/** What a script sees of an error: never the host's own object. */
const errorValue = (e: unknown) => (e instanceof Thrown ? e.value : { name: "Error", message: String((e as Error).message) });

/** Text of a value, for the log and the result. */
function show(v: any) {
  if (typeof v === "string") return v;
  return JSON.stringify(v, (_, x) => (x instanceof Fn ? "[function]" : x), 1) ?? String(v);
}

function globals(tools: string[], call: (name: string, input: unknown) => Promise<string>) {
  const space = (members: Record<string, Function>) =>
    Object.freeze(Object.fromEntries(Object.entries(members).map(([k, f]) => [k, new Fn((a) => f(...a))])));
  const object = (v: any) => (isPlain(v) ? v : {});
  const out: Record<string, any> = {
    tools: space(Object.fromEntries(tools.map((name) => [name, (input: any) => call(name, input ?? {})]))),
    console: space({ log: (...a: any[]) => { process.send!({ log: a.map(show).join(" ").slice(0, 20000) }); } }),
    Math: space(Object.fromEntries(["abs", "max", "min", "floor", "ceil", "round", "trunc", "sqrt", "pow", "random", "sign"].map((k) => [k, (Math as any)[k]]))),
    JSON: space({ parse: (s: any) => JSON.parse(String(s)), stringify: (v: any, _: any, indent: any) => JSON.stringify(v, (__, x) => (x instanceof Fn ? undefined : x), indent) }),
    Object: space({
      keys: (v: any) => Object.keys(object(v)),
      values: (v: any) => Object.values(object(v)),
      entries: (v: any) => Object.entries(object(v)),
      fromEntries: (pairs: any) => { const o = {}; for (const p of list(pairs)) set(o, p[0], p[1]); return o; },
      assign: (to: any, ...from: any[]) => { for (const f of from) for (const [k, v] of Object.entries(object(f))) set(to, k, v); return to; },
    }),
    Array: space({
      isArray: (v: any) => Array.isArray(v),
      from: async (v: any, f?: any) => {
        const items = Array.isArray(v) || typeof v === "string" ? list(v) : Array.from({ length: sized(Number(object(v).length) || 0) });
        return f === undefined ? [...items] : HIGHER.map(items, fn(f), []);
      },
    }),
    // Calls run one after the other, so the values are already there.
    Promise: space({ all: (v: any) => list(v), allSettled: (v: any) => list(v).map((value) => ({ status: "fulfilled", value })) }),
    String: new Fn(([v]) => String(v)),
    Number: new Fn(([v]) => Number(v)),
    Boolean: new Fn(([v]) => Boolean(v)),
    parseInt: new Fn(([v, r]) => parseInt(String(v), r)),
    parseFloat: new Fn(([v]) => parseFloat(String(v))),
    isNaN: new Fn(([v]) => isNaN(v)),
    Error: new Fn(([m]) => ({ name: "Error", message: String(m ?? "") })),
    NaN,
    Infinity,
  };
  const scope = new Scope();
  for (const [name, v] of Object.entries(out)) scope.vars.set(name, { v, fixed: true });
  return scope;
}

async function evaluate(code: string, tools: string[], call: (name: string, input: unknown) => Promise<string>) {
  const source = ts.createSourceFile("script.ts", `async () => {\n${code}\n}`, ts.ScriptTarget.Latest, true);
  const errors = (source as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics;
  const only = source.statements.length === 1 ? source.statements[0] : undefined;
  const wrapper = only && ts.isExpressionStatement(only) && ts.isArrowFunction(only.expression) ? only.expression : undefined;
  if (errors.length || !wrapper) throw new Error(`syntax error: ${errors[0] ? ts.flattenDiagnosticMessageText(errors[0].messageText, " ") : "unbalanced braces"}`);
  return closure(wrapper, new Scope(globals(tools, call))).call([]);
}

/** The one call waiting for the parent. */
let answer: ((m: { out: string; failed: boolean }) => void) | undefined;

async function call(name: string, input: unknown): Promise<string> {
  if (answer) throw new Limit("one tool call at a time");
  const reply = new Promise<{ out: string; failed: boolean }>((resolve) => { answer = resolve; });
  process.send!({ call: name, input });
  const { out, failed } = await reply;
  answer = undefined;
  if (failed) throw new Thrown({ name: "Error", message: out });
  return out;
}

process.on("message", async (m: any) => {
  if (m.code === undefined) { answer?.(m); return; }
  try {
    const value = await evaluate(m.code, m.tools, call);
    process.send!({ done: value === undefined ? "" : show(value).slice(0, 100000) });
  } catch (e) {
    const message = e instanceof Thrown ? show(get(e.value ?? {}, "message") ?? e.value) : e instanceof Jump ? `${e.kind} outside of a loop` : String((e as Error).message);
    process.send!({ error: message.slice(0, 2000) });
  }
});
process.on("disconnect", () => process.exit());
process.send!({ ready: true });
