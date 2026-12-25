# onhold

Rode seu app Node.js com o onhold e veja qual serviço de fora poderia travá-lo ao aceitar uma requisição e nunca responder.

[![CI](https://github.com/marden-melo/onhold/actions/workflows/ci.yml/badge.svg)](https://github.com/marden-melo/onhold/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/onhold-cli)](https://www.npmjs.com/package/onhold-cli)

[English](https://github.com/marden-melo/onhold/blob/main/README.md)

```sh
npx onhold-cli -- npm run dev
```

Use o app como de costume e pare com Ctrl+C. Este é [um servidor pequeno](https://github.com/marden-melo/onhold/blob/main/examples/server.js) depois de uma visita à página dele:

```
$ npx onhold-cli -- node examples/server.js
http://localhost:3000

onhold  Node.js 24.21.0, 4 calls to 4 services

Can wait forever
  brasilapi.com.br  examples/server.js:16  http
  viacep.com.br     examples/server.js:8   axios

Can wait longer than 60 s
  api.github.com  examples/server.js:23  fetch  5 min

Ends within 60 s
  api.frankfurter.dev  examples/server.js:29  fetch  5 s

To see what the app does when a service stops answering:
  npx onhold-cli --silence brasilapi.com.br -- node examples/server.js
```

A saída é real, de 23 de dezembro de 2026. Duas chamadas podem esperar para sempre, uma pode esperar 5 minutos e só a última termina em menos de 60 segundos. A chamada ao `brasilapi.com.br` até tem `timeout: 5000`, mas essa opção do Node.js só envia um evento, e ninguém está ouvindo.

## Veja acontecer

`--silence` faz um serviço aceitar cada requisição e nunca responder. O resto funciona normalmente, então você pode abrir o app e ver o que uma pessoa veria:

```
$ npx onhold-cli --silence viacep.com.br -- node examples/server.js
http://localhost:3000
onhold: viacep.com.br will not answer the call from examples/server.js:8.

onhold  Node.js 24.21.0

viacep.com.br never answered
  examples/server.js:8  axios  still waiting after 20.5 s, when the app ended; nothing was found to end it
```

A página ainda estava carregando quando o visitante desistiu, 20 segundos depois. As requisições vão para um servidor no seu computador, e o serviço de verdade não recebe nada. Dá para repetir a opção para vários serviços e usá-la com um serviço local, como em `--silence localhost:4000`.

## Quanto cada cliente espera

Com as opções padrão, contra um servidor que aceita a conexão e depois fica em silêncio:

| Cliente                                 | Antes da resposta | No meio da resposta |
| --------------------------------------- | ----------------: | ------------------: |
| `fetch`                                 |             5 min |               5 min |
| `undici.request` 8.14                   |             5 min |               5 min |
| `http.request`                          |   **para sempre** |     **para sempre** |
| `http.request` só com `timeout: 2000`   |   **para sempre** |     **para sempre** |
| `axios` 1.23                            |   **para sempre** |     **para sempre** |
| `got` 16.3                              |   **para sempre** |     **para sempre** |
| `node-fetch` 3.3                        |   **para sempre** |     **para sempre** |
| `superagent` 10.4                       |   **para sempre** |     **para sempre** |
| `ky` 2.3                                |              10 s |                10 s |
| `stripe` 23.4                           |              80 s |                80 s |
| `openai` 7.82, `@anthropic-ai/sdk` 1.25 |             5 min |               5 min |
| `@aws-sdk/client-s3` 3.1197             |   **para sempre** |     **para sempre** |

Medido em 23 de dezembro de 2026, no macOS, com Node.js 22.23 e 24.21, uma tentativa cada. Muitas dessas bibliotecas tentam de novo sozinhas, o que multiplica a espera. "Para sempre" quer dizer que a chamada ainda esperava quando o teste a interrompeu, depois de 11 minutos.

Esses tempos são para o silêncio. Um serviço que envia um byte de vez em quando pode segurar a maioria dessas chamadas por muito mais tempo: no mesmo teste, só terminaram as que têm um limite para a chamada inteira.

## Como corrigir

Dê a cada chamada um limite que combine com o que a pessoa está esperando:

```js
await fetch(url, { signal: AbortSignal.timeout(5000) })
await axios.get(url, { timeout: 5000 })
await got(url, { timeout: { request: 5000 } })
http.get(url, { signal: AbortSignal.timeout(5000) }, onResponse)
```

Os SDKs da Stripe, da OpenAI e da Anthropic têm uma opção `timeout` no construtor.

## Para não voltar

O onhold sai com 1 quando uma chamada pode esperar demais, então seus testes podem verificar isso:

```sh
npx onhold-cli -- npm test
```

Se há chamadas que você aceita por enquanto, salve o relatório, faça commit dele e falhe só pelo que for novo ou pior:

```sh
npx onhold-cli --save onhold.json -- npm test
npx onhold-cli --baseline onhold.json -- npm test
```

Uma chamada é a mesma enquanto o serviço, o arquivo e a biblioteca forem os mesmos. A linha pode mudar.

| Opção                  |                                                                                |
| ---------------------- | ------------------------------------------------------------------------------ |
| `--silence <host>`     | Faz este serviço aceitar cada requisição e nunca responder                     |
| `--max <tempo>`        | A maior espera aceitável, como `10s` ou `2m`. O padrão é `60s`                 |
| `--save <arquivo>`     | Salva o relatório, para usar como o aceito                                     |
| `--baseline <arquivo>` | Falha só por problemas que não estão neste relatório                           |
| `--json`               | Mostra o relatório em JSON. O que o seu comando mostra vai então para o stderr |

O código de saída do seu comando é mantido. Se for 0, o onhold sai com 1 quando uma chamada pode esperar demais, e com 2 quando não conseguiu fazer o que você pediu ou observar um processo. O `--save` e o `--baseline` também aceitam os processos listados como não observados.

## Como ele sabe

Ele não confia nas opções, porque uma opção pode não fazer nada. Em cada chamada, ele lê o limite que está mesmo definido na conexão e se alguém escuta esse aviso. Também acompanha os temporizadores e os sinais de cancelamento que começam junto com a chamada: um que iria encerrá-la, e que o seu código cancelou assim que ela terminou, estava ali para limitá-la.

Quando não há prova, a linha vai para `Unknown`, com o motivo, e não faz seu build falhar. O `--silence` tira a dúvida.

Ele foi testado contra servidores locais com os clientes da tabela acima, com apps feitos com Express 5.3, Fastify 5.12 e Next.js 16.5, e com testes rodados por Jest 30, Vitest 5, Mocha 12 e `node:test`.

## O que ele faz com o seu app

Sem `--silence`, nenhuma chamada é alterada, atrasada ou bloqueada. O onhold carrega um arquivo pequeno em cada processo Node.js por meio de `NODE_OPTIONS`. Ele usa os canais de diagnóstico do Node.js e envolve `fetch`, `setTimeout`, `AbortSignal.timeout`, `AbortSignal.any` e o `addEventListener` dos sinais de cancelamento, só para tomar notas. Na máquina das medições acima, cada chamada levou menos de 0,1 ms a mais, e cada processo menos de 20 ms a mais para começar.

Ele também olha os processos e worker threads que o seu app inicia, para avisar dos que não consegue observar.

Você pode notá-lo em dois lugares: `NODE_OPTIONS` tem uma opção a mais, e a pilha de um erro que vem do `fetch` ou de iniciar um processo pode ter uma linha do onhold.

Ele não faz nenhuma chamada de rede própria. O relatório tem serviços, arquivos, linhas e tempos. Nunca tem o caminho ou os parâmetros da URL, cabeçalhos ou conteúdo.

## Limites

- **Ele só vê as chamadas que acontecem.** Uma página que você não abriu ou um caminho sem teste não está no relatório.
- **Só HTTP e só Node.js.** Bancos de dados, filas, `http2` usado direto, gRPC, `curl` e o navegador não estão cobertos. Servidores no seu próprio computador aparecem à parte e não são julgados.
- **Ele olha a chamada, não o que está em volta.** Se algo em volta dela desiste, como o limite de tempo de um framework ou de um teste, o onhold ainda pode dizer que a chamada pode esperar para sempre. Isso é verdade para a chamada, que continua aberta, mas o seu app segue em frente. O `--silence` mostra.
- Algumas bibliotecas, como `got` e `stripe`, enviam a requisição mais tarde, quando o Node.js já não sabe quem pediu. O relatório mostra então a biblioteca e "line not seen".
- O `--silence` age em conexões diretas. Atrás de um proxy HTTP, o app se conecta ao proxy, e não ao serviço.
- O tempo para conectar não está no relatório. Com um endereço que nunca responde, o `fetch` desistiu depois de uns 12 segundos e o `http` depois de uns 77, que é um limite do macOS.
- Um processo não é observado se um script substitui `NODE_OPTIONS` ou se ele começa com um ambiente sem essa variável, como fazem alguns workers. O relatório mostra esses processos em `Not watched`. Ele não vê os que são iniciados por um programa que não é Node.js.
- Apps que usam o modelo de permissões do Node.js (`--permission`) não iniciam com o onhold, a menos que possam ler os arquivos dele.

Ele precisa do Node.js 22.18 ou mais novo e não tem dependências.

## Outras ferramentas

- [apiwatch](https://github.com/vishalsg42/apiwatch) e regras de lint como [`require-network-timeout`](https://www.npmjs.com/package/eslint-plugin-reliability) leem o seu código em vez de rodá-lo. Elas veem código que nunca roda, e não veem o que uma biblioteca faz por dentro.
- [fetch-blackbox](https://github.com/Anubhavguptabhaya/fetch-blackbox) é uma biblioteca para testes que avisa de chamadas `fetch` sem sinal, chamadas repetidas e mais.
- [Toxiproxy](https://github.com/Shopify/toxiproxy) e [Dev Proxy](https://github.com/dotnet/dev-proxy) ficam entre o seu app e um serviço e simulam muitos tipos de falha, em qualquer linguagem.

## Como contribuir

O [CONTRIBUTING.md](https://github.com/marden-melo/onhold/blob/main/CONTRIBUTING.md) mostra onde fica cada coisa. Se o onhold acusar uma chamada que tem limite, abra uma issue: esse é o erro que mais importa aqui.

## Apoio

O onhold é gratuito e vai continuar gratuito. Se ele ajudou você, dá para [apoiar pelo GitHub Sponsors](https://github.com/sponsors/marden-melo), de qualquer país, ou [pelo Mercado Pago](https://link.mercadopago.com.br/hangup), se você está no Brasil.

## Licença

[MIT](https://github.com/marden-melo/onhold/blob/main/LICENSE)
