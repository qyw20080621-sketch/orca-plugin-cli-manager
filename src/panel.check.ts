import { defineCheck } from 'orca/testing'
import {
  createEmptyFixtureState,
  createRichFixtureState,
  FIXTURE_PROXY_DIAGNOSTICS
} from './fixtures.ts'

const richState = createRichFixtureState()
const emptyState = createEmptyFixtureState()

export default defineCheck({
  updates: {
    requests: {
      'cli.getState': () => richState
    },
    persisted: {
      plugin: {
        cli_manager_active_tab: 'updates'
      }
    }
  },
  catalog: {
    requests: {
      'cli.getState': () => richState
    },
    persisted: {
      plugin: {
        cli_manager_active_tab: 'catalog'
      }
    }
  },
  proxy: {
    requests: {
      'cli.getState': () => richState,
      'cli.testProxy': () => FIXTURE_PROXY_DIAGNOSTICS
    },
    persisted: {
      plugin: {
        cli_manager_active_tab: 'proxy'
      }
    }
  },
  empty: {
    requests: {
      'cli.getState': () => emptyState
    },
    persisted: {
      plugin: {
        cli_manager_active_tab: 'updates'
      }
    }
  }
})
