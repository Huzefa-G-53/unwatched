type Token = { kind: 'word' | 'string' | 'punctuation'; text: string; start: number; end: number; line: number };
const wordChar = /[\p{ID_Continue}$]/u;
const expressionStart = new Set(['=', '(', '[', '{', '${', ',', ':', ';', '!', '?', '=>', 'return', 'yield', 'case', 'throw', 'typeof', 'void']);

class Lexer {
  private index = 0;
  private line = 1;
  private previous = '';
  private readonly templateBraces: number[] = [];
  constructor(private readonly source: string) {}

  private take(): string {
    const char = this.source[this.index++] ?? '';
    if (char === '\n') this.line += 1;
    return char;
  }

  private peek(): string { return this.source[this.index] ?? ''; }

  private trivia(): void {
    while (this.index < this.source.length) {
      const pair = this.source.slice(this.index, this.index + 2);
      if (/\s/.test(this.peek())) this.take();
      else if (pair === '//' || (this.index === 0 && pair === '#!')) this.untilLineEnd();
      else if (pair === '/*') this.blockComment();
      else break;
    }
  }

  private untilLineEnd(): void {
    while (this.peek() && this.peek() !== '\n') this.take();
  }

  private blockComment(): void {
    this.index += 2;
    while (this.peek()) {
      if (this.take() === '*' && this.peek() === '/') { this.take(); break; }
    }
  }

  private quoted(delimiter: string): boolean {
    let literal = true;
    while (this.peek()) {
      const char = this.take();
      if (char === delimiter) return literal;
      if (char === '\\') { literal = false; this.take(); }
      if (char === '\n' && delimiter !== '`') return false;
      if (delimiter === '`' && char === '$' && this.peek() === '{') {
        this.take();
        this.templateBraces.push(0);
        return false;
      }
    }
    return false;
  }

  private templateBoundary(char: string): string {
    const index = this.templateBraces.length - 1;
    const depth = this.templateBraces[index];
    if (depth === undefined) return char;
    if (char === '{') this.templateBraces[index] = depth + 1;
    if (char !== '}') return char;
    if (depth > 0) { this.templateBraces[index] = depth - 1; return char; }
    this.templateBraces.pop();
    this.quoted('`');
    return this.templateBraces.length > index ? '${' : char;
  }

  private regex(): void {
    let inClass = false;
    while (this.peek() && this.peek() !== '\n') {
      const char = this.take();
      if (char === '\\') this.take();
      else if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      else if (char === '/' && !inClass) break;
    }
    while (wordChar.test(this.peek())) this.take();
  }

  next(): Token | undefined {
    this.trivia();
    if (!this.peek()) return undefined;
    const start = this.index;
    const line = this.line;
    const char = this.take();
    let kind: Token['kind'] = 'punctuation';
    let text = char;
    if (char === '\'' || char === '"' || char === '`') {
      const depth = this.templateBraces.length;
      if (this.quoted(char)) { kind = 'string'; text = this.source.slice(start + 1, this.index - 1); }
      else if (this.templateBraces.length > depth) text = '${';
    } else if (char === '{' || char === '}') {
      text = this.templateBoundary(char);
    } else if (char === '/' && (!this.previous || expressionStart.has(this.previous))) {
      this.regex();
    } else if (wordChar.test(char)) {
      while (wordChar.test(this.peek())) this.take();
      kind = 'word';
      text = this.source.slice(start, this.index);
    } else if (char === '=' && this.peek() === '>') {
      text += this.take();
    }
    this.previous = kind === 'string' ? 'literal' : text;
    return { kind, text, start, end: this.index, line };
  }
}

function packageLiteral(token: Token, name: string): boolean {
  return token.kind === 'string' && (token.text === name || token.text.startsWith(`${name}/`));
}

export function* packageReferences(source: string, name: string): Generator<{ line: number; start: number; end: number }> {
  const lexer = new Lexer(source);
  let previous: Token | undefined;
  let before: Token | undefined;
  let importStart: Token | undefined;
  let pending: { start: Token; end: number; dynamic: boolean } | undefined;
  for (let token = lexer.next(); token; token = lexer.next()) {
    if (pending && (token.text === ')' || (pending.dynamic && token.text === ',')) && token.kind === 'punctuation') {
      yield { line: pending.start.line, start: pending.start.start, end: pending.end };
    }
    pending = undefined;
    if (packageLiteral(token, name)) {
      if (previous?.kind === 'punctuation' && previous.text === '(' && before && ['import', 'require'].includes(before.text) && before.kind === 'word') {
        pending = { start: before, end: token.end, dynamic: before.text === 'import' };
      } else if (importStart && previous?.kind === 'word' && ['from', 'import'].includes(previous.text)) {
        yield { line: importStart.line, start: importStart.start, end: token.end };
      }
    }
    if (token.kind === 'word' && token.text === 'import' && previous?.text !== '.') importStart = token;
    else if (token.kind === 'string' || token.text === ';' || token.text === '(' || token.text === '=') importStart = undefined;
    before = previous?.kind === 'word' && before?.text === '.' ? undefined : previous;
    previous = token;
  }
}
