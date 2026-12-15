import { assert, describe, test } from 'orca/testing'
import {
  buildChildEnv,
  DEFAULT_PROXY_SETTINGS,
  detectSystemProxy,
  parseWindowsProxyRegistry,
  redactProxySecretsInText,
  redactProxyUrl,
  resolveEffectiveProxy,
  resolveNpmRegistry,
  resolvePypiIndex,
  validateMirrorUrl,
  validateProxyUrl
} from './proxy.ts'

describe('proxy detection, validation, redaction, and env resolution', () => {
  test('parses Windows registry proxy settings and normalizes Clash Verge bare host:port', () => {
    const regOut = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:10808'
    ].join('\r\n')
    assert.deepEqual(parseWindowsProxyRegistry(regOut), {
      enabled: true,
      proxyUrl: 'http://127.0.0.1:10808'
    })

    const multiProto = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;ftp=127.0.0.1:7892'
    ].join('\r\n')
    assert.deepEqual(parseWindowsProxyRegistry(multiProto), {
      enabled: true,
      proxyUrl: 'http://127.0.0.1:7891'
    })

    const socksProto = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    socks=127.0.0.1:10808'
    ].join('\r\n')
    assert.deepEqual(parseWindowsProxyRegistry(socksProto), {
      enabled: true,
      proxyUrl: 'socks5://127.0.0.1:10808'
    })

    const disabledOut = [
      '    ProxyEnable    REG_DWORD    0x0',
      '    ProxyServer    REG_SZ    127.0.0.1:10808'
    ].join('\r\n')
    assert.deepEqual(parseWindowsProxyRegistry(disabledOut), {
      enabled: false,
      proxyUrl: null
    })
  })

  test('detectSystemProxy uses Windows registry first and falls back to env', async () => {
    const winRes = await detectSystemProxy({
      platform: 'win32',
      env: { HTTPS_PROXY: 'http://127.0.0.1:9999' },
      execFile: async () => ({
        stdout: '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    127.0.0.1:10808\n',
        stderr: ''
      })
    })
    assert.deepEqual(winRes, {
      enabled: true,
      proxyUrl: 'http://127.0.0.1:10808',
      source: 'windows-registry'
    })

    const envRes = await detectSystemProxy({
      platform: 'win32',
      env: { HTTPS_PROXY: 'socks5://127.0.0.1:10809' },
      execFile: async () => ({
        stdout: '    ProxyEnable    REG_DWORD    0x0\n',
        stderr: ''
      })
    })
    assert.deepEqual(envRes, {
      enabled: true,
      proxyUrl: 'socks5://127.0.0.1:10809',
      source: 'env'
    })

    const noneRes = await detectSystemProxy({
      platform: 'linux',
      env: {}
    })
    assert.deepEqual(noneRes, {
      enabled: false,
      proxyUrl: null,
      source: 'none'
    })
  })

  test('validates proxy and mirror URLs strictly', () => {
    assert.equal(validateProxyUrl('http://127.0.0.1:10808/'), 'http://127.0.0.1:10808')
    assert.equal(validateProxyUrl('https://proxy.example.com:8443'), 'https://proxy.example.com:8443')
    assert.equal(validateProxyUrl('socks5://127.0.0.1:10808'), 'socks5://127.0.0.1:10808')
    assert.equal(validateProxyUrl('socks5h://127.0.0.1:10808'), 'socks5h://127.0.0.1:10808')

    for (const bad of [
      '',
      '   ',
      'ftp://127.0.0.1:21',
      'javascript:alert(1)',
      'http://127.0.0.1:10808\n--evil',
      'http://127.0.0.1:10808 --flag',
      'http://127.0.0.1:10808\x00'
    ]) {
      assert.throws(() => validateProxyUrl(bad))
    }

    assert.equal(validateMirrorUrl('https://registry.npmmirror.com/'), 'https://registry.npmmirror.com')
    assert.throws(() => validateMirrorUrl('http://insecure.mirror.local'))
    assert.throws(() => validateMirrorUrl('https://user:pass@registry.example.com'))
  })

  test('redacts embedded proxy credentials in URLs and text', () => {
    assert.equal(
      redactProxyUrl('http://alice:s3cr3t!@127.0.0.1:10808'),
      'http://***@127.0.0.1:10808'
    )
    assert.equal(redactProxyUrl('socks5://token@proxy.local:1080'), 'socks5://***@proxy.local:1080')
    assert.equal(redactProxyUrl(null), null)

    const scrubbed = redactProxySecretsInText(
      'curl failed via http://bob:hunter2@127.0.0.1:10808: timeout'
    )
    assert.equal(scrubbed, 'curl failed via http://***@127.0.0.1:10808: timeout')
  })

  test('resolves per-CLI direct/proxy overrides and clears ambient proxy env on direct', () => {
    const sysProxy = {
      enabled: true,
      proxyUrl: 'http://user:pass@127.0.0.1:10808',
      source: 'windows-registry' as const
    }
    const settings = {
      ...DEFAULT_PROXY_SETTINGS,
      perCliProxy: {
        qoder: 'direct' as const,
        grok: 'proxy' as const
      }
    }

    const grokProxy = resolveEffectiveProxy('grok', settings, sysProxy)
    assert.equal(grokProxy.isDirect, false)
    assert.equal(grokProxy.proxyUrl, 'http://user:pass@127.0.0.1:10808')
    assert.equal(grokProxy.redactedProxyUrl, 'http://***@127.0.0.1:10808')
    assert.equal(grokProxy.envPatch.HTTPS_PROXY, 'http://user:pass@127.0.0.1:10808')
    assert.equal(grokProxy.envPatch.GROK_PROXY_URL, undefined)
    assert.equal(grokProxy.envPatch.UV_HTTP_TIMEOUT, '120')

    const qoderDirect = resolveEffectiveProxy('qoder', settings, sysProxy)
    assert.equal(qoderDirect.isDirect, true)
    assert.equal(qoderDirect.proxyUrl, null)
    const childEnv = buildChildEnv(
      {
        PATH: 'C:\\Windows\\System32',
        HTTP_PROXY: 'http://ambient:8888',
        HTTPS_PROXY: 'http://ambient:8888',
        GROK_PROXY_URL: 'https://cli-chat-proxy.grok.com/v1'
      },
      qoderDirect
    )
    assert.equal(childEnv.HTTP_PROXY, undefined)
    assert.equal(childEnv.HTTPS_PROXY, undefined)
    // GROK_PROXY_URL is Grok's enterprise API endpoint (not an HTTP forward proxy) and must be preserved.
    assert.equal(childEnv.GROK_PROXY_URL, 'https://cli-chat-proxy.grok.com/v1')
    assert.equal(childEnv.npm_config_proxy, '')
    assert.equal(childEnv.UV_HTTP_TIMEOUT, '120')
  })

  test('resolves npm and PyPI mirror presets and custom mirrors', () => {
    assert.equal(resolveNpmRegistry(DEFAULT_PROXY_SETTINGS), 'https://registry.npmjs.org')
    assert.equal(
      resolveNpmRegistry({ ...DEFAULT_PROXY_SETTINGS, npmMirror: 'npmmirror' }),
      'https://registry.npmmirror.com'
    )
    assert.equal(
      resolveNpmRegistry({
        ...DEFAULT_PROXY_SETTINGS,
        npmMirror: 'custom',
        customNpmRegistry: 'https://npm.corp.example/'
      }),
      'https://npm.corp.example'
    )

    assert.equal(resolvePypiIndex(DEFAULT_PROXY_SETTINGS), 'https://pypi.org/simple')
    assert.equal(
      resolvePypiIndex({ ...DEFAULT_PROXY_SETTINGS, pypiMirror: 'tsinghua' }),
      'https://pypi.tuna.tsinghua.edu.cn/simple'
    )
  })
})
