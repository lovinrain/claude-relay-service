const http = require('http')
const express = require('express')

const mockAuthenticateApiKey = jest.fn((req, _res, next) => {
  req.apiKey = { id: 'key-1', permissions: 'all' }
  next()
})
const mockHasPermission = jest.fn(() => true)
const mockSelectAccount = jest.fn(async () => ({ id: 'grok-acc-1' }))
const mockGrokHandleRequest = jest.fn((_req, res) => res.json({ handler: 'grok' }))
const mockOpenAIAuthenticate = jest.fn((req, _res, next) => {
  req.apiKey = { id: 'key-1', permissions: 'all' }
  next()
})
const mockOpenAIResponses = jest.fn((_req, res) => res.json({ handler: 'openai' }))

jest.mock('../src/middleware/auth', () => ({
  authenticateApiKey: mockAuthenticateApiKey
}))
jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}))
jest.mock('../src/routes/openaiClaudeRoutes', () => ({
  handleChatCompletion: jest.fn()
}))
jest.mock('../src/handlers/geminiHandlers', () => ({
  handleStandardGenerateContent: jest.fn(),
  handleStandardStreamGenerateContent: jest.fn()
}))
jest.mock('../src/routes/openaiRoutes', () => ({
  CODEX_CLI_INSTRUCTIONS: '',
  handleResponses: jest.fn()
}))
jest.mock('../src/services/apiKeyService', () => ({
  hasPermission: mockHasPermission
}))
jest.mock('../src/services/geminiToOpenAI', () => jest.fn())
jest.mock('../src/services/codexToOpenAI', () => jest.fn())
jest.mock('../src/services/scheduler/grokScheduler', () => ({
  selectAccount: mockSelectAccount
}))
jest.mock('../src/services/relay/grokRelayService', () => ({
  handleRequest: mockGrokHandleRequest
}))

const unifiedRoutes = require('../src/routes/unified')

function createTestServer() {
  const app = express()
  app.use(express.json())
  app.use('/api', unifiedRoutes)
  app.use('/openai', unifiedRoutes)

  const openaiFallback = express.Router()
  openaiFallback.post('/v1/responses', mockOpenAIAuthenticate, mockOpenAIResponses)
  app.use('/openai', openaiFallback)

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function postJson(server, path, body) {
  const payload = JSON.stringify(body)
  const { port } = server.address()
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        let data = ''
        res.on('data', (chunk) => {
          data += chunk
        })
        res.on('end', () => {
          resolve({ status: res.statusCode, body: JSON.parse(data) })
        })
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

describe('unified /v1/responses mount on /openai', () => {
  let server

  beforeAll(async () => {
    server = await createTestServer()
  })

  afterAll(
    () =>
      new Promise((resolve) => {
        server.close(resolve)
      })
  )

  beforeEach(() => {
    jest.clearAllMocks()
    mockHasPermission.mockReturnValue(true)
  })

  test('falls through to openaiRoutes for non-Grok model on /openai/v1/responses without double auth', async () => {
    const res = await postJson(server, '/openai/v1/responses', { model: 'gpt-5.6-luna' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ handler: 'openai' })
    expect(mockAuthenticateApiKey).not.toHaveBeenCalled()
    expect(mockOpenAIAuthenticate).toHaveBeenCalledTimes(1)
    expect(mockOpenAIResponses).toHaveBeenCalledTimes(1)
    expect(mockGrokHandleRequest).not.toHaveBeenCalled()
  })

  test('falls through case-insensitively on /OpenAI/v1/responses', async () => {
    const res = await postJson(server, '/OpenAI/v1/responses', { model: 'gpt-5.6-luna' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ handler: 'openai' })
    expect(mockAuthenticateApiKey).not.toHaveBeenCalled()
    expect(mockOpenAIResponses).toHaveBeenCalledTimes(1)
  })

  test('falls through for missing or non-string model on /openai/v1/responses', async () => {
    const missingRes = await postJson(server, '/openai/v1/responses', {})
    expect(missingRes.status).toBe(200)
    expect(missingRes.body).toEqual({ handler: 'openai' })

    const nonStringRes = await postJson(server, '/openai/v1/responses', { model: 123 })
    expect(nonStringRes.status).toBe(200)
    expect(nonStringRes.body).toEqual({ handler: 'openai' })

    expect(mockAuthenticateApiKey).not.toHaveBeenCalled()
    expect(mockOpenAIResponses).toHaveBeenCalledTimes(2)
  })

  test.each(['grok-4', 'xai/grok-4'])(
    'keeps Grok model %s handled by unifiedRoutes on /openai/v1/responses',
    async (model) => {
      const res = await postJson(server, '/openai/v1/responses', { model })

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ handler: 'grok' })
      expect(mockAuthenticateApiKey).toHaveBeenCalledTimes(1)
      expect(mockOpenAIAuthenticate).not.toHaveBeenCalled()
      expect(mockOpenAIResponses).not.toHaveBeenCalled()
      expect(mockGrokHandleRequest).toHaveBeenCalledTimes(1)
    }
  )

  test('keeps /api/v1/responses rejecting non-Grok models with 400 unsupported_model', async () => {
    const res = await postJson(server, '/api/v1/responses', { model: 'gpt-5.6-luna' })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('unsupported_model')
    expect(mockAuthenticateApiKey).toHaveBeenCalledTimes(1)
    expect(mockOpenAIResponses).not.toHaveBeenCalled()
  })

  test('keeps /api/v1/responses routing Grok models to grokRelayService', async () => {
    const res = await postJson(server, '/api/v1/responses', { model: 'grok-4' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ handler: 'grok' })
    expect(mockAuthenticateApiKey).toHaveBeenCalledTimes(1)
    expect(mockGrokHandleRequest).toHaveBeenCalledTimes(1)
  })
})
