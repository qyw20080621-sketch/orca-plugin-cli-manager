import { defineCheck } from 'orca/testing'

export default defineCheck({
  fresh: {},
  configured: {
    storage: {
      cli_manager_settings_v1: {
        mode: 'custom',
        customProxyUrl: 'http://127.0.0.1:10808',
        noProxy: 'localhost,127.0.0.1,::1',
        npmMirror: 'npmmirror',
        customNpmRegistry: '',
        pypiMirror: 'tsinghua',
        customPypiIndexUrl: '',
        perCliProxy: {},
        maxRetries: 4,
        timeoutSec: 300
      }
    }
  }
})
