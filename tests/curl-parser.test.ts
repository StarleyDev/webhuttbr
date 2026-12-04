import { describe, expect, it } from 'vitest';
import { buildCurlCommand, parseCurlCommand, splitShellArguments } from '../src/shared/curl-parser';

describe('splitShellArguments', () => {
  it('respeita aspas simples, duplas e continuação de linha', () => {
    expect(splitShellArguments(`curl 'a b' "c \\"d\\"" e\\\n  f`)).toEqual(['curl', 'a b', 'c "d"', 'e', 'f']);
  });

  it("decodifica $'...' (formato do Chrome com escapes)", () => {
    expect(splitShellArguments(`curl $'{"a":"x\\u00e7\\n"}'`)).toEqual(['curl', '{"a":"xç\n"}']);
  });
});

describe('parseCurlCommand', () => {
  it('lê o cURL copiado do DevTools (bash)', () => {
    const command = `curl 'https://api.exemplo.com/v1/itens?page=2' \\
  -H 'accept: application/json' \\
  -H 'authorization: Bearer abc' \\
  -b 'sessao=123; tema=escuro' \\
  --data-raw '{"nome":"teste"}' \\
  --compressed`;
    expect(parseCurlCommand(command)).toEqual({
      url: 'https://api.exemplo.com/v1/itens?page=2',
      method: 'POST',
      headers: [
        { name: 'accept', value: 'application/json' },
        { name: 'authorization', value: 'Bearer abc' },
        { name: 'Cookie', value: 'sessao=123; tema=escuro' },
        { name: 'Content-Type', value: 'application/x-www-form-urlencoded' },
      ],
      body: '{"nome":"teste"}',
    });
  });

  it('usa -X explícito, opções grudadas e --opcao=valor', () => {
    const request = parseCurlCommand(`curl -XDELETE --url=https://x.com/a -H'X-Teste: 1'`);
    expect(request.method).toBe('DELETE');
    expect(request.url).toBe('https://x.com/a');
    expect(request.headers).toEqual([{ name: 'X-Teste', value: '1' }]);
  });

  it('com -G manda os dados na query', () => {
    const request = parseCurlCommand(`curl -G https://x.com/busca -d q=abc -d page=1`);
    expect(request).toMatchObject({ method: 'GET', url: 'https://x.com/busca?q=abc&page=1', body: undefined });
  });

  it('converte -u em Basic e aceita URL sem esquema', () => {
    const request = parseCurlCommand(`curl -u user:senha x.com/api`);
    expect(request.url).toBe('http://x.com/api');
    expect(request.headers).toEqual([{ name: 'Authorization', value: 'Basic ' + btoa('user:senha') }]);
  });

  it('lê o formato cmd do Windows (^")', () => {
    const request = parseCurlCommand(`curl ^"https://x.com/a^" ^\n  -H ^"accept: */*^"`);
    expect(request.url).toBe('https://x.com/a');
    expect(request.headers).toEqual([{ name: 'accept', value: '*/*' }]);
  });

  it('rejeita comandos que não são cURL ou sem URL', () => {
    expect(() => parseCurlCommand('wget https://x.com')).toThrow('curl');
    expect(() => parseCurlCommand('curl -H "a: b"')).toThrow('URL');
  });

  it('ida e volta com buildCurlCommand', () => {
    const original = { url: "https://x.com/a?b='c'", method: 'PUT', headers: [{ name: 'A', value: "it's" }], body: '{"x":1}' };
    expect(parseCurlCommand(buildCurlCommand(original))).toEqual({
      ...original,
      headers: [...original.headers, { name: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
    });
  });
});
