/**
 * Gerador de dados brasileiros de teste: CPF/CNPJ com dígitos verificadores válidos, RG (padrão SP),
 * CEP coerente com a cidade, telefone/celular com DDD real, nome, e-mail, chave Pix, UF, cidade,
 * endereço e datas. Usado pelas variáveis {{cpf}}, {{cnpj.formatado}}… (template.ts), pelo mock de
 * GraphQL (sorteio com semente) e pela importação de OpenAPI (nome do campo → variável).
 *
 * Sintaxe das variáveis:
 * - `{{cpf}}` só números; `{{cpf.formatado}}` com máscara (vale para cpf, cnpj, cep, rg, telefone, celular).
 * - `{{cpf#cliente}}`: o mesmo valor em toda a resposta para o rótulo `cliente`. A variante não
 *   importa: `{{cpf#cliente}}` e `{{cpf.formatado#cliente}}` são o mesmo CPF, com e sem máscara. Variáveis
 *   da mesma "família" com o mesmo rótulo também combinam: `{{nome.completo#c}}` e `{{email#c}}` são da
 *   mesma pessoa; `{{cidade#c}}`, `{{uf#c}}`, `{{cep#c}}` e `{{endereco#c}}`, do mesmo endereço.
 *
 * Todos os dados são fictícios (CPF/CNPJ válidos só no cálculo do dígito, sem dono real conhecido).
 */
/** Gerador de número em [0, 1) (mesmo contrato do `RandomSource` de template.ts). */
export type RandomSource = () => number;

// ───────────────────────────── utilidades ─────────────────────────────

function getRandomInt(random: RandomSource, min: number, max: number): number {
  return Math.floor(min + random() * (max - min + 1));
}

function pickItem<T>(items: readonly T[], random: RandomSource): T {
  return items[Math.floor(random() * items.length)];
}

function createDigits(count: number, random: RandomSource): number[] {
  return Array.from({ length: count }, () => getRandomInt(random, 0, 9));
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

// ───────────────────────────── CPF ─────────────────────────────

/** Dígito verificador do CPF para os dígitos dados (peso começa em length + 1 e desce até 2). */
function getCpfCheckDigit(digits: number[]): number {
  const sum = digits.reduce((total, digit, index) => total + digit * (digits.length + 1 - index), 0);
  const rest = (sum * 10) % 11;
  return rest === 10 ? 0 : rest;
}

/** CPF válido, só números (11 dígitos). Nunca todos iguais (111.111.111-11 é rejeitado pelos validadores). */
export function createCpf(random: RandomSource = Math.random): string {
  let base = createDigits(9, random);
  while (base.every((digit) => digit === base[0])) base = createDigits(9, random);
  const first = getCpfCheckDigit(base);
  const second = getCpfCheckDigit([...base, first]);
  return [...base, first, second].join('');
}

export function formatCpf(digits: string): string {
  return digits.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
}

/** O CPF (com ou sem máscara) tem os dígitos verificadores certos? */
export function isValidCpf(text: string): boolean {
  const digits = text.replace(/[.\-\s]/g, '');
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) return false;
  const numbers = [...digits].map(Number);
  return getCpfCheckDigit(numbers.slice(0, 9)) === numbers[9] && getCpfCheckDigit(numbers.slice(0, 10)) === numbers[10];
}

// ───────────────────────────── CNPJ (numérico e alfanumérico) ─────────────────────────────

const CNPJ_FIRST_WEIGHTS = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_SECOND_WEIGHTS = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_ALPHANUMERIC_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * Valor do caractere no cálculo do dígito: código ASCII − 48 (regra da Receita para o CNPJ
 * alfanumérico de 2026; para números dá o próprio dígito, então serve aos dois formatos).
 */
function getCnpjCharValue(char: string): number {
  return char.charCodeAt(0) - 48;
}

function getCnpjCheckDigit(chars: string, weights: number[]): number {
  const sum = [...chars].reduce((total, char, index) => total + getCnpjCharValue(char) * weights[index], 0);
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

function appendCnpjCheckDigits(base: string): string {
  const first = getCnpjCheckDigit(base, CNPJ_FIRST_WEIGHTS);
  return `${base}${first}${getCnpjCheckDigit(`${base}${first}`, CNPJ_SECOND_WEIGHTS)}`;
}

/** CNPJ válido, só números (14 dígitos), de matriz (0001). */
export function createCnpj(random: RandomSource = Math.random): string {
  let root = createDigits(8, random);
  while (root.every((digit) => digit === root[0])) root = createDigits(8, random);
  return appendCnpjCheckDigits(`${root.join('')}0001`);
}

/** CNPJ alfanumérico (formato de julho/2026): 12 caracteres 0-9/A-Z e 2 dígitos verificadores numéricos. */
export function createAlphanumericCnpj(random: RandomSource = Math.random): string {
  const root = Array.from({ length: 8 }, () => pickItem([...CNPJ_ALPHANUMERIC_CHARS], random)).join('');
  // Garante pelo menos uma letra: senão seria só um CNPJ numérico comum.
  const withLetter = /[A-Z]/.test(root) ? root : `${pickItem([...'ABCDEFGHJKLMNPQRSTUVWXYZ'], random)}${root.slice(1)}`;
  return appendCnpjCheckDigits(`${withLetter}0001`);
}

export function formatCnpj(chars: string): string {
  return chars.replace(/^(\w{2})(\w{3})(\w{3})(\w{4})(\d{2})$/, '$1.$2.$3/$4-$5');
}

/** O CNPJ (numérico ou alfanumérico, com ou sem máscara) tem os dígitos verificadores certos? */
export function isValidCnpj(text: string): boolean {
  const chars = text.replace(/[./\-\s]/g, '').toUpperCase();
  if (!/^[0-9A-Z]{12}\d{2}$/.test(chars) || /^(\d)\1{13}$/.test(chars)) return false;
  return appendCnpjCheckDigits(chars.slice(0, 12)) === chars;
}

// ───────────────────────────── RG (padrão SP) ─────────────────────────────

/** RG no padrão de SP: 8 dígitos + dígito mod 11 (pesos 2 a 9; resto 10 vira X). */
export function createRg(random: RandomSource = Math.random): string {
  const digits = createDigits(8, random);
  digits[0] = getRandomInt(random, 1, 9);
  return `${digits.join('')}${getRgCheckDigit(digits)}`;
}

function getRgCheckDigit(digits: number[]): string {
  const sum = digits.reduce((total, digit, index) => total + digit * (index + 2), 0);
  const rest = sum % 11;
  return rest === 10 ? 'X' : String(rest);
}

export function isValidRg(text: string): boolean {
  const chars = text.replace(/[.\-\s]/g, '').toUpperCase();
  if (!/^\d{8}[\dX]$/.test(chars)) return false;
  return getRgCheckDigit([...chars.slice(0, 8)].map(Number)) === chars[8];
}

export function formatRg(chars: string): string {
  return chars.replace(/^(\d{2})(\d{3})(\d{3})([\dX])$/, '$1.$2.$3-$4');
}

// ───────────────────────────── cidades, CEP e telefone ─────────────────────────────

interface BrazilianCity {
  name: string;
  uf: string;
  /** DDD principal da cidade. */
  ddd: number;
  /** Faixa de CEP da cidade (5 primeiros dígitos, inclusivo). */
  cepRange: [number, number];
}

/** Capitais (e Campinas) com DDD e faixa de CEP reais. */
export const BRAZILIAN_CITIES: readonly BrazilianCity[] = [
  { name: 'São Paulo', uf: 'SP', ddd: 11, cepRange: [1000, 5999] },
  { name: 'Campinas', uf: 'SP', ddd: 19, cepRange: [13000, 13139] },
  { name: 'Rio de Janeiro', uf: 'RJ', ddd: 21, cepRange: [20000, 23799] },
  { name: 'Belo Horizonte', uf: 'MG', ddd: 31, cepRange: [30000, 31999] },
  { name: 'Vitória', uf: 'ES', ddd: 27, cepRange: [29000, 29099] },
  { name: 'Salvador', uf: 'BA', ddd: 71, cepRange: [40000, 42499] },
  { name: 'Aracaju', uf: 'SE', ddd: 79, cepRange: [49000, 49099] },
  { name: 'Recife', uf: 'PE', ddd: 81, cepRange: [50000, 52999] },
  { name: 'Maceió', uf: 'AL', ddd: 82, cepRange: [57000, 57099] },
  { name: 'João Pessoa', uf: 'PB', ddd: 83, cepRange: [58000, 58099] },
  { name: 'Natal', uf: 'RN', ddd: 84, cepRange: [59000, 59099] },
  { name: 'Fortaleza', uf: 'CE', ddd: 85, cepRange: [60000, 61599] },
  { name: 'Teresina', uf: 'PI', ddd: 86, cepRange: [64000, 64099] },
  { name: 'São Luís', uf: 'MA', ddd: 98, cepRange: [65000, 65099] },
  { name: 'Belém', uf: 'PA', ddd: 91, cepRange: [66000, 66999] },
  { name: 'Macapá', uf: 'AP', ddd: 96, cepRange: [68900, 68914] },
  { name: 'Manaus', uf: 'AM', ddd: 92, cepRange: [69000, 69099] },
  { name: 'Boa Vista', uf: 'RR', ddd: 95, cepRange: [69300, 69339] },
  { name: 'Rio Branco', uf: 'AC', ddd: 68, cepRange: [69900, 69923] },
  { name: 'Porto Velho', uf: 'RO', ddd: 69, cepRange: [76800, 76834] },
  { name: 'Brasília', uf: 'DF', ddd: 61, cepRange: [70000, 72799] },
  { name: 'Goiânia', uf: 'GO', ddd: 62, cepRange: [74000, 74899] },
  { name: 'Palmas', uf: 'TO', ddd: 63, cepRange: [77000, 77249] },
  { name: 'Cuiabá', uf: 'MT', ddd: 65, cepRange: [78000, 78109] },
  { name: 'Campo Grande', uf: 'MS', ddd: 67, cepRange: [79000, 79129] },
  { name: 'Curitiba', uf: 'PR', ddd: 41, cepRange: [80000, 82999] },
  { name: 'Florianópolis', uf: 'SC', ddd: 48, cepRange: [88000, 88099] },
  { name: 'Porto Alegre', uf: 'RS', ddd: 51, cepRange: [90000, 91999] },
];

/** DDDs válidos no Brasil (Anatel). */
export const BRAZILIAN_AREA_CODES: readonly number[] = [
  11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 24, 27, 28, 31, 32, 33, 34, 35, 37, 38, 41, 42, 43, 44, 45, 46, 47, 48, 49,
  51, 53, 54, 55, 61, 62, 63, 64, 65, 66, 67, 68, 69, 71, 73, 74, 75, 77, 79, 81, 82, 83, 84, 85, 86, 87, 88, 89,
  91, 92, 93, 94, 95, 96, 97, 98, 99,
];

const STREET_TYPES = ['Rua', 'Avenida', 'Travessa', 'Alameda'];
const STREET_NAMES = ['das Flores', 'Sete de Setembro', 'XV de Novembro', 'Brasil', 'Paulista', 'Getúlio Vargas', 'Tiradentes', 'São João', 'da Liberdade', 'Santos Dumont', 'Dom Pedro II', 'das Palmeiras', 'Rio Branco', 'Marechal Deodoro'];
const DISTRICTS = ['Centro', 'Jardim América', 'Vila Nova', 'Boa Vista', 'Santa Cruz', 'Bela Vista', 'Liberdade', 'Copacabana', 'Savassi', 'Moinhos de Vento'];

interface BrazilianAddress {
  city: BrazilianCity;
  /** CEP só números (8 dígitos). */
  cep: string;
  street: string;
  number: number;
  district: string;
}

function createAddress(random: RandomSource): BrazilianAddress {
  const city = pickItem(BRAZILIAN_CITIES, random);
  const prefix = getRandomInt(random, city.cepRange[0], city.cepRange[1]);
  return {
    city,
    cep: `${String(prefix).padStart(5, '0')}${String(getRandomInt(random, 0, 999)).padStart(3, '0')}`,
    street: `${pickItem(STREET_TYPES, random)} ${pickItem(STREET_NAMES, random)}`,
    number: getRandomInt(random, 1, 3999),
    district: pickItem(DISTRICTS, random),
  };
}

export function formatCep(digits: string): string {
  return digits.replace(/^(\d{5})(\d{3})$/, '$1-$2');
}

function formatAddress(address: BrazilianAddress): string {
  return `${address.street}, ${address.number} - ${address.district}, ${address.city.name} - ${address.city.uf}, ${formatCep(address.cep)}`;
}

/** Telefone fixo só números: DDD + 8 dígitos começando com 2 a 5. */
function createLandline(random: RandomSource, ddd = pickItem(BRAZILIAN_AREA_CODES, random)): string {
  return `${ddd}${getRandomInt(random, 2, 5)}${createDigits(7, random).join('')}`;
}

/** Celular só números: DDD + 9 + 8 dígitos (o primeiro de 6 a 9, faixa de celular). */
function createCellphone(random: RandomSource, ddd = pickItem(BRAZILIAN_AREA_CODES, random)): string {
  return `${ddd}9${getRandomInt(random, 6, 9)}${createDigits(7, random).join('')}`;
}

/** `(11) 3456-7890` ou `(11) 98765-4321`. */
export function formatPhone(digits: string): string {
  return digits.length === 11
    ? digits.replace(/^(\d{2})(\d{5})(\d{4})$/, '($1) $2-$3')
    : digits.replace(/^(\d{2})(\d{4})(\d{4})$/, '($1) $2-$3');
}

// ───────────────────────────── Pix ─────────────────────────────

/** Chave aleatória do Pix (EVP): UUID v4 em minúsculas, como o DICT devolve. */
export function createPixRandomKey(random: RandomSource = Math.random): string {
  const bytes = Array.from({ length: 16 }, () => getRandomInt(random, 0, 255));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ───────────────────────────── pessoas ─────────────────────────────

const BR_FIRST_NAMES = [
  'Ana', 'Beatriz', 'Bruna', 'Camila', 'Carla', 'Fernanda', 'Gabriela', 'Helena', 'Isabela', 'Júlia', 'Larissa', 'Letícia',
  'Luana', 'Mariana', 'Natália', 'Patrícia', 'Rafaela', 'Sofia', 'Valentina', 'Vitória',
  'André', 'Arthur', 'Bernardo', 'Bruno', 'Caio', 'Daniel', 'Diego', 'Eduardo', 'Felipe', 'Gabriel', 'Gustavo', 'Heitor',
  'João', 'Lucas', 'Matheus', 'Miguel', 'Pedro', 'Rafael', 'Thiago', 'Vinícius',
];
const BR_LAST_NAMES = [
  'Silva', 'Santos', 'Oliveira', 'Souza', 'Rodrigues', 'Ferreira', 'Alves', 'Pereira', 'Lima', 'Gomes', 'Costa', 'Ribeiro',
  'Martins', 'Carvalho', 'Almeida', 'Lopes', 'Soares', 'Fernandes', 'Vieira', 'Barbosa', 'Rocha', 'Dias', 'Nascimento',
  'Andrade', 'Moreira', 'Nunes', 'Marques', 'Machado', 'Mendes', 'Freitas', 'Cardoso', 'Ramos', 'Araújo', 'Teixeira',
];
const EMAIL_DOMAINS = ['exemplo.com.br', 'exemplo.com', 'teste.com.br'];

interface BrazilianPerson {
  firstName: string;
  middleName: string;
  lastName: string;
  emailNumber: number;
  emailDomain: string;
}

function createPerson(random: RandomSource): BrazilianPerson {
  const lastName = pickItem(BR_LAST_NAMES, random);
  let middleName = pickItem(BR_LAST_NAMES, random);
  if (middleName === lastName) middleName = pickItem(BR_LAST_NAMES, random);
  return {
    firstName: pickItem(BR_FIRST_NAMES, random),
    middleName,
    lastName,
    emailNumber: getRandomInt(random, 1, 99),
    emailDomain: pickItem(EMAIL_DOMAINS, random),
  };
}

function toEmailPart(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function formatPersonEmail(person: BrazilianPerson): string {
  return `${toEmailPart(person.firstName)}.${toEmailPart(person.lastName)}${person.emailNumber}@${person.emailDomain}`;
}

// ───────────────────────────── datas ─────────────────────────────

const DAY_MS = 86_400_000;

/** Data (meia-noite UTC) entre `minDaysAgo` e `maxDaysAgo` dias atrás. */
function createPastDate(random: RandomSource, minDaysAgo: number, maxDaysAgo: number): Date {
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  return new Date(today - getRandomInt(random, minDaysAgo, maxDaysAgo) * DAY_MS);
}

function formatIsoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function formatBrazilianDay(date: Date): string {
  return `${pad2(date.getUTCDate())}/${pad2(date.getUTCMonth() + 1)}/${date.getUTCFullYear()}`;
}

// ───────────────────────────── tabela de variáveis ─────────────────────────────

interface BrazilianVariable<T = unknown> {
  /** Variáveis da mesma família e mesmo rótulo (`#cliente`) reaproveitam o mesmo valor. */
  family: string;
  create: (random: RandomSource) => T;
  render: (value: T) => string;
}

function defineVariable<T>(family: string, create: (random: RandomSource) => T, render: (value: T) => string): BrazilianVariable {
  return { family, create, render } as BrazilianVariable;
}

const identity = (value: string) => value;

/** Todas as variáveis de dado brasileiro, na ordem do menu "Inserir dado brasileiro". */
const BRAZILIAN_VARIABLES: Record<string, BrazilianVariable> = {
  'cpf': defineVariable('cpf', createCpf, identity),
  'cpf.formatado': defineVariable('cpf', createCpf, formatCpf),
  'cnpj': defineVariable('cnpj', createCnpj, identity),
  'cnpj.formatado': defineVariable('cnpj', createCnpj, formatCnpj),
  'cnpj.alfanumerico': defineVariable('cnpjAlfanumerico', createAlphanumericCnpj, identity),
  'cnpj.alfanumerico.formatado': defineVariable('cnpjAlfanumerico', createAlphanumericCnpj, formatCnpj),
  'rg': defineVariable('rg', createRg, identity),
  'rg.formatado': defineVariable('rg', createRg, formatRg),
  'nome': defineVariable('pessoa', createPerson, (p) => p.firstName),
  'nome.completo': defineVariable('pessoa', createPerson, (p) => `${p.firstName} ${p.middleName} ${p.lastName}`),
  'sobrenome': defineVariable('pessoa', createPerson, (p) => p.lastName),
  'email': defineVariable('pessoa', createPerson, formatPersonEmail),
  'telefone': defineVariable('telefone', (random) => createLandline(random), identity),
  'telefone.formatado': defineVariable('telefone', (random) => createLandline(random), formatPhone),
  'celular': defineVariable('celular', (random) => createCellphone(random), identity),
  'celular.formatado': defineVariable('celular', (random) => createCellphone(random), formatPhone),
  'cep': defineVariable('endereco', createAddress, (a) => a.cep),
  'cep.formatado': defineVariable('endereco', createAddress, (a) => formatCep(a.cep)),
  'endereco': defineVariable('endereco', createAddress, formatAddress),
  'logradouro': defineVariable('endereco', createAddress, (a) => `${a.street}, ${a.number}`),
  'bairro': defineVariable('endereco', createAddress, (a) => a.district),
  'cidade': defineVariable('endereco', createAddress, (a) => a.city.name),
  'uf': defineVariable('endereco', createAddress, (a) => a.city.uf),
  'pix': defineVariable('pix', createPixRandomKey, identity),
  'pix.email': defineVariable('pessoa', createPerson, formatPersonEmail),
  'pix.cpf': defineVariable('cpf', createCpf, identity),
  'pix.cnpj': defineVariable('cnpj', createCnpj, identity),
  'pix.telefone': defineVariable('celular', (random) => createCellphone(random), (digits) => `+55${digits}`),
  'data': defineVariable('data', (random) => createPastDate(random, 0, 365), formatIsoDay),
  'data.br': defineVariable('data', (random) => createPastDate(random, 0, 365), formatBrazilianDay),
  'dataNascimento': defineVariable('dataNascimento', (random) => createPastDate(random, 18 * 365 + 5, 80 * 365), formatIsoDay),
  'dataNascimento.br': defineVariable('dataNascimento', (random) => createPastDate(random, 18 * 365 + 5, 80 * 365), formatBrazilianDay),
};

/** Nomes das variáveis (sem chaves), para o menu do editor e a ajuda. */
export const BRAZILIAN_VARIABLE_NAMES = Object.keys(BRAZILIAN_VARIABLES);

/** Valores já sorteados numa resposta, por `família#rótulo`. Um Map novo por resposta. */
export type BrazilianNamedValues = Map<string, unknown>;

const LABEL_PATTERN = /^([\w.]+?)\s*#\s*([\w-]+)$/;

/**
 * Valor de `{{expressão}}` se for uma variável de dado brasileiro (`cpf`, `cpf.formatado#cliente`…);
 * undefined = não é (o template segue para as outras variáveis).
 */
export function resolveBrazilianVariable(
  expression: string,
  namedValues?: BrazilianNamedValues,
  random: RandomSource = Math.random,
): string | undefined {
  const labeled = LABEL_PATTERN.exec(expression);
  const name = labeled ? labeled[1] : expression;
  const variable = BRAZILIAN_VARIABLES[name];
  if (!variable) return undefined;
  if (!labeled || !namedValues) return variable.render(variable.create(random));
  const key = `${variable.family}#${labeled[2]}`;
  if (!namedValues.has(key)) namedValues.set(key, variable.create(random));
  return variable.render(namedValues.get(key));
}

/** É uma variável de dado brasileiro conhecida (sem rótulo)? */
export function isBrazilianVariableName(name: string): boolean {
  return Object.hasOwn(BRAZILIAN_VARIABLES, name);
}

// ───────────────────────────── nome do campo → variável ─────────────────────────────

/** Campo normalizado (minúsculas, sem `_`/`-`/acentos) → variável. A primeira regra que casa vale. */
const FIELD_NAME_RULES: Array<[RegExp, string]> = [
  [/cnpj/, 'cnpj'],
  [/cpf|^documento$|^document$/, 'cpf'],
  [/^rg$|^numerorg$/, 'rg'],
  [/pix/, 'pix'],
  [/^(cep|zip|zipcode|postalcode|codigopostal)$/, 'cep.formatado'],
  [/celular|mobile|cellphone|whatsapp|^phone|phonenumber$/, 'celular.formatado'],
  [/telefone|^fone$/, 'telefone.formatado'],
  [/^(datanascimento|nascimento|birthdate|birthday|dateofbirth|dtnascimento)$/, 'dataNascimento'],
  [/^(uf|siglauf|estadouf)$/, 'uf'],
  [/^(cidade|city|municipio)$/, 'cidade'],
  [/^(bairro|district|neighborhood)$/, 'bairro'],
  [/^(endereco|enderecocompleto|address|fulladdress)$/, 'endereco'],
  [/^(logradouro|rua|street)$/, 'logradouro'],
  [/^(nomecompleto|fullname|nome|nomecliente|customername)$/, 'nome.completo'],
  [/^(primeironome|firstname|givenname)$/, 'nome'],
  [/^(sobrenome|lastname|surname|familyname)$/, 'sobrenome'],
];

/**
 * Variável de dado brasileiro para um campo de texto pelo nome (`cpf`, `customerCpf`, `cep`,
 * `telefone`…); undefined = sem palpite (o gerador usa a regra genérica dele).
 */
export function getBrazilianVariableForFieldName(fieldName: string): string | undefined {
  const normalized = fieldName.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[_\-\s]/g, '').toLowerCase();
  return FIELD_NAME_RULES.find(([pattern]) => pattern.test(normalized))?.[1];
}
