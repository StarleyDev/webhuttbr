/**
 * `Date` de verdade para o código da extensão. O build injeta este módulo (esbuild `inject`) no
 * lugar do `Date` global: no mundo MAIN a viagem no tempo troca `window.Date`, e o motor página
 * (atrasos, limite de banda, duração gravada pela escuta, {{now}} dos templates) precisa continuar
 * no relógio real. Avaliado no início do bundle, antes de qualquer patch.
 */
const RealDate = globalThis.Date;
export { RealDate as Date };
