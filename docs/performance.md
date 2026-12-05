# Desempenho com muitas regras

A extensão procura a regra em todo fetch/XHR da página (motor página) e em toda requisição pausada
pelo `chrome.debugger` (motor CDP). Este documento registra como medir esse custo e os números de
antes e depois da otimização.

## Como medir

| Comando | O que mede |
| --- | --- |
| `npm run bench` | Microbenchmarks em Node das funções puras: casamento com 10/100/500 regras de tipos variados (lista × índice), curinga e regex, condições de header/query com escopo por domínio, GraphQL, templates e `jsonPatch`/regex num JSON de ~1 MB. `-- --quick` roda mais rápido. |
| `npm run bench:browser` | Build + navegador real (puppeteer, mesmo setup do `e2e.mjs`): 1.000 fetches por cenário (5 rodadas intercaladas de 200), sem a extensão, com a extensão sem regras e com 1 ou 200 regras em cada motor; tempo de abrir o painel com 500 regras e de redesenhar a lista a cada tecla da busca. Aceita o caminho do navegador como argumento (padrão `/usr/bin/brave`). |

As 199 regras "que não casam" do cenário de navegador misturam todos os tipos (contém, começa com,
igual, curinga, regex, condições de header/query, GraphQL) e 1 em 5 tem escopo por domínio. A última
regra é a que casa: é o pior caso da lista, porque todas as anteriores são testadas.

Os cenários de **mock** não vão à rede: a diferença entre "200 regras, a última (mock)" e "1 regra
(mock)" é o custo de procurar a regra. Os outros dependem da rede local, que oscila (±0,5 ms por
requisição entre execuções, inclusive no "sem a extensão"); compare as ordens de grandeza.

Máquina das medições: Intel i9-14900HX, Linux, Node 24, Brave headless, com outros processos rodando
(os números absolutos variam de uma execução para outra).

## Resultados

### Casamento em Node (µs por requisição)

"Antes" é o `findMatchingRule` original. "Depois" é o índice (`createRuleMatcher`), que os dois
motores usam agora.

| Cenário | Antes | Depois |
| --- | ---: | ---: |
| misto, 10 regras, requisições variadas | 1,05 | 0,36 |
| misto, 100 regras, requisições variadas | 8,33 | 1,36 |
| misto, 500 regras, requisições variadas | 15,91 | 2,86 |
| misto, 500 regras, nenhuma casa | 57,74 | 5,84 |
| curinga, 100 regras, nenhuma casa | 95,44 | 1,14 |
| curinga, 500 regras, nenhuma casa | 481,44 | 28,31 |
| regex, 500 regras, nenhuma casa | 29,89 | 14,90 |
| condições + domínio, 100 regras, nenhuma casa | 103,24 | 10,01 |
| condições + domínio, 500 regras, nenhuma casa | 501,65 | 47,53 |
| GraphQL, 100 regras, nenhuma casa | 104,19 | 5,03 |
| GraphQL, 500 regras, nenhuma casa | 623,72 | 20,08 |
| templates: replace com 4 variáveis | 3,75 | 4,39 (igual, dentro do ruído) |
| `jsonPatch`: 3 operações em JSON de ~1 MB | 6.466 | 6.733 (igual: é o `JSON.parse` + `JSON.stringify` do body) |
| regex: troca global em texto de ~1 MB | 410 | 416 (igual) |

### Navegador (ms por requisição, mediana)

| Cenário | Antes | Depois |
| --- | ---: | ---: |
| sem a extensão | 1,53 | 1,59 |
| extensão, nenhuma regra | 1,51 | 1,51 |
| motor página, 1 regra que casa (modify) | 4,50 | 1,84 |
| motor página, 200 regras, nenhuma casa | 2,97 | 1,21 |
| motor página, 200 regras, a última casa (modify) | 6,58 | 1,85 |
| motor página, 1 regra (mock, sem rede) | 0,051 | 0,035 |
| motor página, 200 regras, a última (mock, sem rede) | 0,115 | 0,064 |
| motor CDP, 1 regra que casa (modify) | 13,34 | 2,63 |
| motor CDP, 200 regras, nenhuma casa | 3,90 | 2,04 |
| motor CDP, 200 regras, a última casa (modify) | 9,76 | 3,00 |
| motor CDP, 1 regra (mock, sem rede) | 9,27 | 2,12 |
| motor CDP, 200 regras, a última (mock, sem rede) | 10,80 | 1,99 |
| **painel com 500 regras: abrir até a lista aparecer** | 220 ms | 111 ms |
| **painel com 500 regras: busca, por tecla** | 84 ms | 14 ms |

Custo de procurar entre 200 regras (mock 200 − mock 1): motor página 64 → 28 µs; motor CDP ficou
abaixo do ruído da medição depois da mudança.

## O que foi otimizado

1. **Índice das regras (`createRuleMatcher` em `src/shared/match.ts`)**, montado uma vez por
   payload (motor página, quando as regras chegam) e por versão do cache de regras (motor CDP,
   `WeakMap` pela lista do `getCachedRules`). Separa as regras ativas por motor, na ordem da lista
   (a primeira que casa continua vencendo), e deixa pronto o que antes era refeito a cada requisição
   e a cada regra:
   - regex e curingas compilados (o curinga antes refazia a conversão para texto a cada teste);
     curinga e "começa com" testam um caractere antes do `startsWith`, e o curinga confere o trecho
     fixo antes de rodar a regex;
   - escopo por domínio com o padrão já interpretado; a URL da página é lida uma vez por requisição
     (antes: `new URL` + regex nova do host por regra de domínio, a cada requisição);
   - condições de header/query com os nomes normalizados e o curinga do valor compilado; headers e
     query da requisição normalizados uma vez por requisição (antes: `new URL` por regra);
   - operações GraphQL lidas do body uma vez por requisição (antes: `JSON.parse` do body por regra
     GraphQL).
   O `findMatchingRule` original continua existindo (é a referência dos testes e do WebSocket/SSE).
   Regra malformada (campo ausente ou de outro tipo) não é compilada: é testada pelo caminho original,
   que lança o mesmo erro no mesmo ponto, e o motor trata como antes.
2. **Body da requisição só é lido quando uma regra candidata precisa.** Antes, bastava existir uma
   regra com GraphQL ou "body contém" na aba para todo fetch/XHR ter o body lido. Agora só quando
   alguma regra que pode casar (escopo, método, URL, headers e query) olha o body
   (`RuleMatcher.isRequestBodyNeeded`). Se nenhuma olha, o body não muda o resultado.
3. **Log de acertos em lotes numa rajada (`src/background/hit-log.ts`).** Cada acerto lia e regravava
   o log inteiro (até 300 entradas) no `storage.session`, cerca de 1 ms do service worker por acerto,
   o que atrasava a próxima requisição pausada do CDP (e pesava no motor página também). Agora as
   primeiras 10 gravações por segundo continuam imediatas (uso normal não muda); acima disso, os
   acertos que chegam são gravados juntos, no máximo 10 vezes por segundo, com o mesmo conteúdo e
   ordem. Foi o maior ganho por requisição nos cenários com regra que casa.
4. **Cache de regex** estendido: curinga (texto → regex compilada) e host com curinga do escopo por
   domínio (`*.meusite.com`), que antes criava uma `RegExp` a cada teste.
5. **Templates:** várias `{{body.x}}` na mesma regra reaproveitam o JSON do body da requisição já
   interpretado (antes, um `JSON.parse` por variável).
6. **Painel:** a linha de cada regra é guardada e reaproveitada enquanto a regra, o grupo, a seleção e
   as abas abertas não mudam (a busca e o filtro redesenhavam as 500 linhas a cada tecla; o script
   caiu de ~24 ms para ~1,5 ms por redesenho). `content-visibility: auto` nas linhas deixa layout e
   pintura só para as visíveis. Não foi preciso virtualizar a lista.

## Fora do escopo / limites conhecidos

- Pré-filtro por host (índice de regras por host da URL) não foi feito: com o índice acima, testar
  500 regras custa poucos µs, bem abaixo do ruído da rede; a maioria das regras reais é "contém" um
  trecho do caminho, que um índice por host não ajudaria.
- `jsonPatch` em JSON grande é dominado pelo `JSON.parse` + `JSON.stringify` do body (~6 ms por MB);
  não há cópia extra para tirar.
- No motor CDP, cada requisição que casa continua custando a ida e volta do `chrome.debugger`
  (~0,5–1 ms), independente do número de regras.
