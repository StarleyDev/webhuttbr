import { describe, expect, it } from 'vitest';
import { decodeBase64ToBytes, encodeBytesToBase64 } from '../src/shared/base64';
import {
  ProtoParseError, buildProtoRegistry, decodeMessageWithType, encodeMessageWithType, findProtoMethodByUrlPath,
  getUserMessageTypeNames, parseProtoFile,
} from '../src/shared/proto-schema';
import { getProtobufBodyKind, isProtobufContentType } from '../src/shared/protobuf-content-type';
import {
  buildProtobufMockBodyBase64, decodeProtobufBody, getExchangeProtobufKinds, getGrpcStatus, getProtobufUrlPath,
} from '../src/shared/protobuf-exchange';
import {
  buildGrpcWebBody, buildGrpcWebFrame, decodeGrpcWebTextBody, decodeRawProtobuf, encodeRawProtobufJson, parseGrpcWebFrames,
  parseGrpcWebTrailers,
} from '../src/shared/protobuf-wire';
import type { CapturedExchange } from '../src/shared/types';

const hex = (text: string) => Uint8Array.from(text.replace(/\s+/g, '').match(/../g)!.map((byte) => parseInt(byte, 16)));
const toHex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(' ');
const concat = (...parts: Uint8Array[]) => {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
};

const COMMON_PROTO = {
  name: 'common.proto',
  content: `
    syntax = "proto3";
    package shop.common;
    // Moeda do preço
    enum Currency { CURRENCY_UNSPECIFIED = 0; BRL = 1; USD = 2; }
    message Money { int64 cents = 1; Currency currency = 2; }
  `,
};

const SHOP_PROTO = {
  name: 'shop/v1/shop.proto',
  content: `
    syntax = "proto3";
    package shop.v1;
    import "common.proto";
    import "google/protobuf/timestamp.proto";
    option java_package = "com.example.shop";
    option (custom.opt) = { a: 1 b: "x" };

    /* Produto
       com várias linhas */
    message Product {
      string id = 1;
      string name = 2 [json_name = "productName"];
      shop.common.Money price = 3;
      repeated string tags = 4;
      repeated int32 stock_by_store = 5;
      map<string, int32> attributes = 6;
      Status status = 7;
      sint32 delta = 8;
      double rating = 9;
      bytes thumbnail = 10;
      bool active = 11;
      google.protobuf.Timestamp created_at = 12;
      oneof promo { string coupon = 13; int32 discount_percent = 14; }
      reserved 20 to 25;
      enum Status { STATUS_UNSPECIFIED = 0; AVAILABLE = 1; SOLD_OUT = 2; }
      message Variant { string sku = 1; }
      repeated Variant variants = 15;
    }

    message GetProductRequest { string id = 1; }
    message ListProductsResponse { repeated Product products = 1; }

    service ProductService {
      rpc GetProduct (GetProductRequest) returns (Product);
      rpc ListProducts (GetProductRequest) returns (stream ListProductsResponse) { option deprecated = true; }
    }
  `,
};

describe('Content-Type de gRPC-web / Protobuf', () => {
  it('reconhece os tipos e ignora os outros', () => {
    expect(getProtobufBodyKind('application/grpc-web+proto')).toBe('grpc-web');
    expect(getProtobufBodyKind('application/grpc-web')).toBe('grpc-web');
    expect(getProtobufBodyKind('application/grpc-web-text; charset=utf-8')).toBe('grpc-web-text');
    expect(getProtobufBodyKind('application/x-protobuf')).toBe('protobuf');
    expect(getProtobufBodyKind('Application/Protobuf')).toBe('protobuf');
    expect(isProtobufContentType('application/json')).toBe(false);
    expect(isProtobufContentType('application/grpc-web+json')).toBe(false);
    expect(isProtobufContentType(undefined)).toBe(false);
  });
});

describe('decodificação crua (sem .proto)', () => {
  it('varint, string, mensagem aninhada e repetidos', () => {
    // 1: 150 · 2: "testing" · 3: { 1: 1 } · 4: 1, 4: 2 (repetido)
    const bytes = hex('08 96 01 12 07 74 65 73 74 69 6e 67 1a 02 08 01 20 01 20 02');
    expect(decodeRawProtobuf(bytes)).toEqual({ '1:varint': 150, '2:string': 'testing', '3:message': { '1:varint': 1 }, '4:varint': [1, 2] });
  });

  it('fixed32/fixed64, bytes não legíveis e varint grande', () => {
    const bytes = hex('0d 00 00 80 3f 11 01 00 00 00 00 00 00 00 1a 02 ff fe 20 ff ff ff ff ff ff ff ff ff 01');
    expect(decodeRawProtobuf(bytes)).toEqual({
      '1:fixed32': 0x3f800000, '2:fixed64': '1', '3:bytes': encodeBytesToBase64(hex('ff fe')), '4:varint': '18446744073709551615',
    });
  });

  it('bytes inválidos lançam erro (tag inválida, truncado)', () => {
    expect(() => decodeRawProtobuf(hex('0a 05 61'))).toThrow();
    expect(() => decodeRawProtobuf(hex('07'))).toThrow();
  });

  it('a forma crua volta aos mesmos bytes', () => {
    const bytes = hex('08 96 01 12 07 74 65 73 74 69 6e 67 1a 02 08 01 20 01 20 02 2d 00 00 80 3f');
    expect(toHex(encodeRawProtobufJson(decodeRawProtobuf(bytes)))).toBe(toHex(bytes));
    expect(() => encodeRawProtobufJson({ name: 'x' })).toThrow(/invalid key/);
  });
});

describe('frames do gRPC-web', () => {
  it('separa várias mensagens e os trailers', () => {
    const body = concat(
      buildGrpcWebFrame('data', hex('08 01')),
      buildGrpcWebFrame('data', hex('08 02')),
      buildGrpcWebFrame('trailers', new TextEncoder().encode('grpc-status: 5\r\ngrpc-message: Produto%20n%C3%A3o%20encontrado\r\n')),
    );
    expect(toHex(body.subarray(0, 7))).toBe('00 00 00 00 02 08 01');
    const parsed = parseGrpcWebFrames(body);
    expect(parsed.isTruncated).toBe(false);
    expect(parsed.frames.map((frame) => frame.type)).toEqual(['data', 'data', 'trailers']);
    const trailers = parseGrpcWebTrailers(parsed.frames[2].payload);
    expect(trailers).toEqual([{ name: 'grpc-status', value: '5' }, { name: 'grpc-message', value: 'Produto%20n%C3%A3o%20encontrado' }]);
    expect(getGrpcStatus(trailers, [])).toEqual({ code: 5, name: 'NOT_FOUND', message: 'Produto não encontrado' });
  });

  it('frame incompleto marca truncado; status também vem dos headers (só trailers)', () => {
    const full = buildGrpcWebFrame('data', hex('08 01 10 02'));
    expect(parseGrpcWebFrames(full.subarray(0, 6))).toEqual({ frames: [], isTruncated: true });
    expect(getGrpcStatus([], [{ name: 'Grpc-Status', value: '16' }])?.name).toBe('UNAUTHENTICATED');
    expect(getGrpcStatus([], [])).toBeUndefined();
  });

  it('grpc-web-text: base64 em blocos separados (cada um com padding)', () => {
    const first = buildGrpcWebFrame('data', hex('08 01'));
    const second = buildGrpcWebFrame('trailers', new TextEncoder().encode('grpc-status:0\r\n'));
    const text = encodeBytesToBase64(first) + encodeBytesToBase64(second);
    expect(text.indexOf('=')).toBeLessThan(text.length - 2); // padding no meio
    expect(toHex(decodeGrpcWebTextBody(text))).toBe(toHex(concat(first, second)));
    const decoded = decodeProtobufBody('grpc-web-text', new TextEncoder().encode(text));
    expect(decoded.messages[0].json).toEqual({ '1:varint': 1 });
    expect(getGrpcStatus(decoded.trailers, [])?.code).toBe(0);
  });

  it('frame comprimido não é decodificado; base64 inválido vira erro', () => {
    const body = concat(Uint8Array.of(1, 0, 0, 0, 1, 0x08));
    expect(decodeProtobufBody('grpc-web', body).messages[0]).toMatchObject({ isCompressed: true, error: 'compressed frame' });
    expect(decodeProtobufBody('grpc-web-text', new TextEncoder().encode('@@@')).messages[0].error).toBe('invalid base64');
  });
});

describe('.proto: parser e registro', () => {
  it('lê pacotes, imports, enums aninhados, oneof, map, serviço e opções', () => {
    const parsed = parseProtoFile(SHOP_PROTO);
    expect(parsed.packageName).toBe('shop.v1');
    expect(parsed.imports).toEqual(['common.proto', 'google/protobuf/timestamp.proto']);
    expect(parsed.messages.map((m) => m.fullName)).toEqual([
      'shop.v1.Product', 'shop.v1.Product.Variant', 'shop.v1.GetProductRequest', 'shop.v1.ListProductsResponse',
    ]);
    expect(parsed.enums.map((e) => e.fullName)).toEqual(['shop.v1.Product.Status']);
    const product = parsed.messages[0];
    expect(product.fields.find((f) => f.name === 'attributes')).toMatchObject({ mapKeyType: 'string', type: 'int32', number: 6 });
    expect(product.fields.find((f) => f.name === 'discount_percent')).toMatchObject({ number: 14, label: 'optional' });
    expect(parsed.services[0].methods[1]).toMatchObject({ name: 'ListProducts', responseStream: true });
  });

  it('resolve tipos entre arquivos e deduz o método pelo caminho da URL', () => {
    const registry = buildProtoRegistry([SHOP_PROTO, COMMON_PROTO]);
    expect(registry.errors).toEqual([]);
    expect(registry.missingImports).toEqual([]);
    const product = registry.messages.get('shop.v1.Product')!;
    expect(product.fields.find((f) => f.name === 'price')!.type).toBe('shop.common.Money');
    expect(product.fields.find((f) => f.name === 'status')!.type).toBe('shop.v1.Product.Status');
    expect(product.fields.find((f) => f.name === 'created_at')!.type).toBe('google.protobuf.Timestamp');
    expect(findProtoMethodByUrlPath(registry, '/api/shop.v1.ProductService/GetProduct')).toMatchObject({
      requestType: 'shop.v1.GetProductRequest', responseType: 'shop.v1.Product',
    });
    expect(findProtoMethodByUrlPath(registry, '/shop.v1.ProductService/Nope')).toBeUndefined();
    expect(getUserMessageTypeNames(registry)).not.toContain('google.protobuf.Timestamp');
  });

  it('import faltando e tipo desconhecido viram aviso; erro de sintaxe diz a linha', () => {
    const registry = buildProtoRegistry([SHOP_PROTO]);
    expect(registry.missingImports).toEqual(['common.proto']);
    expect(registry.errors.some((e) => e.message.includes('shop.common.Money'))).toBe(true);
    expect(() => parseProtoFile({ name: 'x.proto', content: 'syntax = "proto3";\nmessage A {\n  string a = ;\n}' }))
      .toThrow(ProtoParseError);
    expect(() => parseProtoFile({ name: 'x.proto', content: 'syntax = "proto3";\nmessage A {\n  string a = ;\n}' })).toThrow(/line 3/);
  });

  it('proto2: required, packed explícito e grupo', () => {
    const registry = buildProtoRegistry([{ name: 'legacy.proto', content: `
      syntax = "proto2";
      message Legacy {
        required int32 id = 1;
        repeated int32 plain = 2;
        repeated int32 packed_values = 3 [packed = true];
        optional group Extra = 4 { optional string note = 5; }
        extensions 100 to 199;
      }
      extend Legacy { optional int32 ext = 100; }
    ` }]);
    expect(registry.errors).toEqual([]);
    const bytes = encodeMessageWithType(registry, 'Legacy', { id: 7, plain: [1, 2], packed_values: [3, 4], extra: { note: 'oi' } });
    // proto2 sem packed: um tag por item; com packed: um bloco só; grupo entre 0x23 e 0x24.
    expect(toHex(bytes)).toBe('08 07 10 01 10 02 1a 02 03 04 23 2a 02 6f 69 24');
    expect(decodeMessageWithType(registry, 'Legacy', bytes)).toEqual({ id: 7, plain: [1, 2], packed_values: [3, 4], extra: { note: 'oi' } });
  });
});

describe('mensagem ⇄ JSON com o tipo', () => {
  const registry = buildProtoRegistry([SHOP_PROTO, COMMON_PROTO]);
  const productJson = {
    id: 'p1',
    name: 'Café',
    price: { cents: '1990', currency: 'BRL' },
    tags: ['quente', 'grão'],
    stock_by_store: [3, 0, 150],
    attributes: { peso: 500 },
    status: 'SOLD_OUT',
    delta: -2,
    rating: 4.5,
    thumbnail: encodeBytesToBase64(hex('89 50 4e 47')),
    active: true,
    created_at: { seconds: '1700000000', nanos: 5 },
    discount_percent: 10,
    variants: [{ sku: 'A' }, { sku: 'B' }],
  };

  it('bytes escritos à mão decodificam com nomes de campos e enums', () => {
    // id "p1", price { cents 1990, currency BRL }, status SOLD_OUT, delta -2 (zigzag 3), stock packed [3, 0, 150]
    const bytes = hex('0a 02 70 31 1a 05 08 c6 0f 10 01 38 02 40 03 2a 04 03 00 96 01');
    expect(decodeMessageWithType(registry, 'shop.v1.Product', bytes)).toEqual({
      id: 'p1', price: { cents: '1990', currency: 'BRL' }, status: 'SOLD_OUT', delta: -2, stock_by_store: [3, 0, 150],
    });
  });

  it('ida e volta: JSON → bytes → JSON (todos os tipos usados)', () => {
    const bytes = encodeMessageWithType(registry, 'shop.v1.Product', productJson);
    expect(decodeMessageWithType(registry, 'shop.v1.Product', bytes)).toEqual(productJson);
  });

  it('aceita lowerCamelCase e número de enum; campo desconhecido e tipo errado dão erro com o caminho', () => {
    const bytes = encodeMessageWithType(registry, 'shop.v1.Product', { stockByStore: [1], status: 1 });
    expect(decodeMessageWithType(registry, 'shop.v1.Product', bytes)).toEqual({ stock_by_store: [1], status: 'AVAILABLE' });
    expect(() => encodeMessageWithType(registry, 'shop.v1.Product', { nope: 1 })).toThrow('$.nope: field not in shop.v1.Product');
    expect(() => encodeMessageWithType(registry, 'shop.v1.Product', { price: { currency: 'EUR' } })).toThrow('$.price.currency');
    expect(() => encodeMessageWithType(registry, 'shop.v1.Product', { tags: 'x' })).toThrow('expected a list');
  });

  it('campo que o .proto não conhece (ou de outro wire type) vai cru com #; enum desconhecido fica como número', () => {
    const bytes = hex('0a 02 70 31 38 09 f8 01 2a 58 01 5a 01 41');
    expect(decodeMessageWithType(registry, 'shop.v1.Product', bytes)).toEqual({ id: 'p1', status: 9, '#31:varint': 42, active: true, '#11:string': 'A' });
  });
});

describe('troca gravada: decodificar e criar mock', () => {
  const registry = buildProtoRegistry([SHOP_PROTO, COMMON_PROTO]);

  it('gRPC-web com várias mensagens tipadas e trailers', () => {
    const messages = [{ products: [{ id: 'a' }] }, { products: [{ id: 'b', status: 'AVAILABLE' }] }];
    const base64 = buildProtobufMockBodyBase64('grpc-web', messages, {
      registry, typeName: 'shop.v1.ListProductsResponse', grpcStatus: 0, grpcMessage: 'tudo certo',
    });
    const decoded = decodeProtobufBody('grpc-web', decodeBase64ToBytes(base64), { registry, typeName: 'shop.v1.ListProductsResponse' });
    expect(decoded.messages.map((message) => message.json)).toEqual(messages);
    expect(decoded.messages.every((message) => message.mode === 'typed')).toBe(true);
    expect(getGrpcStatus(decoded.trailers, [])).toEqual({ code: 0, name: 'OK', message: 'tudo certo' });
  });

  it('tipo que não bate cai na forma crua com o aviso', () => {
    // price (Money) com bytes que não formam mensagem.
    const body = buildGrpcWebBody([hex('1a 01 ff')], [{ name: 'grpc-status', value: '0' }]);
    const decoded = decodeProtobufBody('grpc-web', body, { registry, typeName: 'shop.v1.Product' });
    expect(decoded.messages[0]).toMatchObject({ mode: 'raw', json: { '3:bytes': '/w==' } });
    expect(decoded.messages[0].typeError).toBeTruthy();
  });

  it('grpc-web-text e Protobuf puro no mock; mock cru sem .proto', () => {
    const text = buildProtobufMockBodyBase64('grpc-web-text', [{ '1:string': 'p1' }], {});
    const textBytes = decodeBase64ToBytes(text);
    expect(new TextDecoder().decode(textBytes)).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(decodeProtobufBody('grpc-web-text', textBytes).messages[0].json).toEqual({ '1:string': 'p1' });
    const plain = buildProtobufMockBodyBase64('protobuf', [{ id: 'x' }], { registry, typeName: 'shop.v1.GetProductRequest' });
    expect(toHex(decodeBase64ToBytes(plain))).toBe('0a 01 78');
    const decodedPlain = decodeProtobufBody('protobuf', decodeBase64ToBytes(plain), { registry, typeName: 'shop.v1.GetProductRequest' });
    expect(decodedPlain.messages[0].json).toEqual({ id: 'x' });
  });

  it('reconhece a troca pelo Content-Type e tira o caminho da URL', () => {
    const exchange = {
      request: { url: 'https://x.test/shop.v1.ProductService/GetProduct?a=1', method: 'POST', headers: [{ name: 'Content-Type', value: 'application/grpc-web-text' }], hasBody: true },
      response: { status: 200, statusText: 'OK', headers: [], mimeType: 'application/grpc-web-text+proto', hasBody: true, isBinary: true, bodyTruncated: false },
    } as unknown as CapturedExchange;
    expect(getExchangeProtobufKinds(exchange)).toEqual({ request: 'grpc-web-text', response: 'grpc-web-text' });
    expect(getProtobufUrlPath(exchange.request.url)).toBe('/shop.v1.ProductService/GetProduct');
  });
});
