/**
 * Cartão "JWT" no inspetor da Escuta: cada token achado na requisição (Authorization, cookies,
 * headers da volta, bodies) com header e payload decodificados, datas (exp/iat/nbf) com "vence em" /
 * "vencido há", papéis e escopos, e botões que criam uma regra trocando o token da requisição por
 * uma variação (vencido, outro claim, sem assinatura). A lógica fica em shared/jwt.ts.
 *
 * A assinatura não é verificada nem recriada: o cartão avisa que o token gerado é inválido para o
 * servidor (serve para testar o tratamento de 401/403 no front ou com backend em modo dev).
 */
import { showPromptDialog } from '../shared/app-dialog';
import { createElement, showToast } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  type FoundJwt, type JwtLocation, type JwtVariantKind, buildExpiredJwt, buildJwtVariantRulePartial, buildJwtWithClaims, buildUnsignedJwt,
  findJwtsInExchange, formatJwtDuration, getJwtRoles, getJwtTimes, isJwtLocationReplaceable, maskJwtPayload, parseJwtClaimChanges,
} from '../shared/jwt';
import type { CapturedExchange, CapturedExchangeBodies, Rule, RuleScope } from '../shared/types';
import { createMaskedDataNotice, getMaskedToastSuffix, isSensitiveDataMaskEnabled } from './privacy-mask';

export interface JwtInspectorOptions {
  getScopeForNewRule: () => RuleScope;
  /** Abre o editor com a regra nova (ainda não salva). */
  onCreateRule: (partial: Partial<Rule>) => void;
}

function getLocationLabel(location: JwtLocation): string {
  switch (location.kind) {
    case 'requestHeader': return t('jwt.locationRequestHeader', { name: location.name });
    case 'cookie': return t('jwt.locationCookie', { name: location.name });
    case 'responseHeader': return t('jwt.locationResponseHeader', { name: location.name });
    case 'requestBody': return t('jwt.locationRequestBody');
    case 'responseBody': return t('jwt.locationResponseBody');
  }
}

function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/** Payload como a tela mostra/copia: com a Máscara LGPD, claims pessoais viram ••••••. */
function getDisplayedPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return isSensitiveDataMaskEnabled() ? maskJwtPayload(payload) : payload;
}

const TIME_CLAIM_LABEL_KEYS: Record<'exp' | 'iat' | 'nbf', TranslationKey> = { exp: 'jwt.claimExp', iat: 'jwt.claimIat', nbf: 'jwt.claimNbf' };

function renderTimes(found: FoundJwt): HTMLElement | null {
  const times = getJwtTimes(found.decoded.payload, Date.now());
  if (times.claims.length === 0) return null;
  return createElement('dl', { class: 'jwt-times' },
    ...times.claims.flatMap((claim) => {
      const relative = claim.claim === 'exp'
        ? t(claim.deltaMs > 0 ? 'jwt.expiresIn' : 'jwt.expiredAgo', { duration: formatJwtDuration(claim.deltaMs) })
        : t(claim.deltaMs > 0 ? 'jwt.inFuture' : 'jwt.agoShort', { duration: formatJwtDuration(claim.deltaMs) });
      const tone = claim.claim === 'exp' ? (claim.deltaMs > 0 ? 'status-ok' : 'status-error') : claim.claim === 'nbf' && claim.deltaMs > 0 ? 'status-warn' : '';
      return [
        createElement('dt', {}, `${t(TIME_CLAIM_LABEL_KEYS[claim.claim])} (${claim.claim})`),
        createElement('dd', { 'data-claim': claim.claim },
          new Date(claim.at).toLocaleString(), ' · ', createElement('span', { class: tone }, relative)),
      ];
    }),
  );
}

function renderRoles(found: FoundJwt): HTMLElement | null {
  const roles = getJwtRoles(found.decoded.payload);
  if (roles.length === 0) return null;
  return createElement('div', { class: 'jwt-roles' },
    ...roles.map((role) => createElement('div', { class: 'row jwt-role-row' },
      createElement('span', { class: 'small muted' }, `${role.claim}:`),
      ...role.values.map((value) => createElement('span', { class: 'listen-graphql-badge jwt-role' }, value)),
    )),
  );
}

/** Cria (no editor, sem salvar) a regra que troca o token pela variação. */
function createVariantRule(exchange: CapturedExchange, found: FoundJwt, kind: JwtVariantKind, token: string, options: JwtInspectorOptions): void {
  const nameKeys: Record<JwtVariantKind, TranslationKey> = { expired: 'jwt.ruleNameExpired', claims: 'jwt.ruleNameClaims', unsigned: 'jwt.ruleNameUnsigned' };
  let path = exchange.request.url;
  try {
    path = new URL(exchange.request.url).pathname;
  } catch {
    // URL inválida: usa como veio.
  }
  const partial = buildJwtVariantRulePartial(exchange, found, token, {
    scope: options.getScopeForNewRule(), ruleName: t(nameKeys[kind], { method: exchange.request.method, path }),
  });
  if (partial) options.onCreateRule(partial);
}

async function askClaimChanges(): Promise<Record<string, unknown> | undefined> {
  const text = await showPromptDialog({
    title: t('jwt.claimsDialogTitle'), label: t('jwt.claimsDialogLabel'), placeholder: 'role=admin, tenant="b"',
    confirmLabel: t('jwt.claimsDialogConfirm'),
    validate: (value) => (parseJwtClaimChanges(value) ? undefined : t('jwt.claimsDialogInvalid')),
  });
  return text === undefined ? undefined : parseJwtClaimChanges(text);
}

function renderJwtCard(exchange: CapturedExchange, found: FoundJwt, index: number, options: JwtInspectorOptions): HTMLElement {
  const isMasked = isSensitiveDataMaskEnabled();
  const times = getJwtTimes(found.decoded.payload, Date.now());
  const canCreateRule = isJwtLocationReplaceable(found.location) && !exchange.stream;
  const variantButton = (kind: JwtVariantKind, labelKey: TranslationKey, titleKey: TranslationKey, buildToken: () => Promise<string | undefined> | string | undefined) =>
    createElement('button', {
      type: 'button', class: 'listen-action-button', 'data-action': `jwt-${kind}`, title: t(titleKey), disabled: !canCreateRule,
      onclick: async () => {
        const token = await buildToken();
        if (token) createVariantRule(exchange, found, kind, token, options);
      },
    }, createIcon('key-round', { tone: 'outgoing' }), ` ${t(labelKey)}`);
  const statusText = times.isExpired ? t('jwt.statusExpired') : times.isNotYetValid ? t('jwt.statusNotYetValid') : t('jwt.statusValid');
  return createElement('section', { class: 'listen-card jwt-card', 'data-jwt-index': String(index), 'data-jwt-location': found.location.kind },
    createElement('div', { class: 'listen-card-title-row' },
      createElement('h3', { class: 'listen-card-title' }, createIcon('key-round', { tone: 'ref' }), ` JWT · ${getLocationLabel(found.location)}`),
      createElement('span', { class: `listen-card-aside jwt-status ${times.isExpired ? 'status-error' : times.isNotYetValid ? 'status-warn' : 'status-ok'}` },
        `${String(found.decoded.header.alg ?? '?')} · ${statusText}`),
    ),
    isMasked && createMaskedDataNotice(),
    renderTimes(found),
    renderRoles(found),
    createElement('details', { class: 'listen-headers' },
      createElement('summary', {}, t('jwt.header')),
      createElement('pre', { class: 'code listen-code' }, formatJson(found.decoded.header)),
    ),
    createElement('details', { class: 'listen-headers', open: true },
      createElement('summary', {}, t('jwt.payload')),
      createElement('pre', { class: 'code listen-code jwt-payload' }, formatJson(getDisplayedPayload(found.decoded.payload))),
    ),
    createElement('div', { class: 'listen-actions jwt-actions' },
      variantButton('expired', 'jwt.variantExpired', 'jwt.variantExpiredTitle', () => buildExpiredJwt(found.decoded, Date.now())),
      variantButton('claims', 'jwt.variantClaims', 'jwt.variantClaimsTitle', async () => {
        const changes = await askClaimChanges();
        return changes && buildJwtWithClaims(found.decoded, changes);
      }),
      variantButton('unsigned', 'jwt.variantUnsigned', 'jwt.variantUnsignedTitle', () => buildUnsignedJwt(found.decoded)),
      createElement('button', {
        type: 'button', class: 'listen-action-button', 'data-action': 'jwt-copy-payload',
        onclick: async () => {
          await navigator.clipboard.writeText(formatJson(getDisplayedPayload(found.decoded.payload)));
          showToast(t('jwt.payloadCopied') + (isSensitiveDataMaskEnabled() ? getMaskedToastSuffix() : ''));
        },
      }, createIcon('copy'), ` ${t('jwt.copyPayload')}`),
    ),
    createElement('p', { class: 'help jwt-signature-note' },
      canCreateRule ? t('jwt.signatureNote') : t('jwt.notReplaceableNote')),
    !isMasked && createElement('details', { class: 'listen-headers' },
      createElement('summary', {}, t('jwt.rawToken')),
      createElement('pre', { class: 'code listen-code jwt-raw' }, found.decoded.token),
    ),
  );
}

/** Cartões "JWT" da requisição (vazio quando não há token). */
export function renderJwtInspectorCards(
  exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined, options: JwtInspectorOptions,
): HTMLElement[] {
  let found: FoundJwt[];
  try {
    found = findJwtsInExchange(exchange, bodies);
  } catch {
    return [];
  }
  return found.map((item, index) => renderJwtCard(exchange, item, index, options));
}

