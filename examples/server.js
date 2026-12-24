// The app of the README: one page that asks four services. Run it from this repository:
//   npx onhold-cli -- node examples/server.js
import { createServer } from 'node:http'
import https from 'node:https'
import axios from 'axios'

async function address(cep) {
  const { data } = await axios.get(`https://viacep.com.br/ws/${cep}/json/`)
  return data.localidade
}

// It looks like it has a limit, but this option only sends an event that nobody listens to.
const bank = (code) =>
  new Promise((resolve, reject) => {
    https
      .get(`https://brasilapi.com.br/api/banks/v1/${code}`, { timeout: 5000 }, async (response) =>
        resolve(JSON.parse(Buffer.concat(await response.toArray())).name),
      )
      .on('error', reject)
  })

async function stars(repository) {
  const response = await fetch(`https://api.github.com/repos/${repository}`)
  return (await response.json()).stargazers_count
}

async function dollar() {
  const url = 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=BRL'
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  return (await response.json()).rates.BRL
}

const server = createServer(async (_, response) => {
  try {
    const page = [
      await address('01001000'),
      await bank(1),
      await stars('nodejs/node'),
      await dollar(),
    ]
    response.end(JSON.stringify(page))
  } catch (error) {
    response.writeHead(502).end(error.message)
  }
})
server.listen(3000, () => console.log('http://localhost:3000'))
