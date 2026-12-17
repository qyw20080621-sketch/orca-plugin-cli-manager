import type { CliCategory } from '../protocol.ts'

export type DesktopFeedKind = 'cursor-api' | 'electron-yml' | 'github-release' | 'in-app-only'

export interface CliCatalogEntry {
  id: string
  name: string
  category: CliCategory
  description: string
  homepage: string
  packageOrRepo: string
  binaryNames: string[]
  supportsDirectChinaMirror: boolean
  channelOptions: string[]
  readOnly: boolean
  readOnlyReason: string | null
  /** For desktop entries, relative path parts under LOCALAPPDATA or APPDATA. */
  desktopLocation?: {
    envVar: 'LOCALAPPDATA' | 'APPDATA'
    subPath: string[]
    binaryRelPath?: string[]
  }
  /** GitHub owner/repo when different from packageOrRepo (e.g. desktop release checks). */
  githubRepo?: string
  /** Desktop update feed strategy. */
  supportsDesktopFeed?: DesktopFeedKind
  /** Public release or download page URL for desktop entries. */
  releasePageUrl?: string
  /** True when the desktop entry is a launchable GUI desktop application. */
  isGuiApp?: boolean
  /** For native grok CLI. */
  gcsFallbackBase?: string
}

export const CLI_CATALOG: readonly CliCatalogEntry[] = [
  // Native (3)
  {
    id: 'grok',
    name: 'Grok Build CLI',
    category: 'native',
    description: 'xAI Grok coding CLI with x.ai/cli and GCS artifact fallback.',
    homepage: 'https://x.ai/cli',
    packageOrRepo: 'x.ai/cli',
    binaryNames: ['grok'],
    supportsDirectChinaMirror: false,
    channelOptions: ['stable', 'alpha'],
    readOnly: false,
    readOnlyReason: null,
    gcsFallbackBase: 'https://storage.googleapis.com/grok-build-public-artifacts/cli'
  },
  {
    id: 'opencode',
    name: 'OpenCode CLI',
    category: 'native',
    description: 'Open-source AI coding agent CLI from anomalyco/opencode.',
    homepage: 'https://github.com/anomalyco/opencode',
    packageOrRepo: 'anomalyco/opencode',
    binaryNames: ['opencode'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'goose',
    name: 'Goose CLI',
    category: 'native',
    description: 'Block Goose extensible AI developer agent CLI.',
    homepage: 'https://github.com/block/goose',
    packageOrRepo: 'block/goose',
    binaryNames: ['goose'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },

  // npm (15)
  {
    id: 'claude',
    name: 'Claude Code',
    category: 'npm',
    description: 'Anthropic official agentic coding CLI.',
    homepage: 'https://www.npmjs.com/package/@anthropic-ai/claude-code',
    packageOrRepo: '@anthropic-ai/claude-code',
    binaryNames: ['claude'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    category: 'npm',
    description: 'OpenAI Codex coding agent CLI with platform binary optionalDependencies.',
    homepage: 'https://www.npmjs.com/package/@openai/codex',
    packageOrRepo: '@openai/codex',
    binaryNames: ['codex'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    category: 'npm',
    description: 'Google Gemini open-source terminal AI agent.',
    homepage: 'https://www.npmjs.com/package/@google/gemini-cli',
    packageOrRepo: '@google/gemini-cli',
    binaryNames: ['gemini'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    category: 'npm',
    description: 'GitHub Copilot standalone terminal CLI.',
    homepage: 'https://www.npmjs.com/package/@github/copilot',
    packageOrRepo: '@github/copilot',
    binaryNames: ['copilot'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy CLI',
    category: 'npm',
    description: 'Tencent CodeBuddy coding assistant CLI.',
    homepage: 'https://www.npmjs.com/package/@tencent-ai/codebuddy-code',
    packageOrRepo: '@tencent-ai/codebuddy-code',
    binaryNames: ['codebuddy'],
    supportsDirectChinaMirror: true,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'openclaw',
    name: 'OpenClaw CLI',
    category: 'npm',
    description: 'OpenClaw AI agent CLI.',
    homepage: 'https://www.npmjs.com/package/openclaw',
    packageOrRepo: 'openclaw',
    binaryNames: ['openclaw'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code CLI',
    category: 'npm',
    description: 'Alibaba Qwen Code terminal coding agent.',
    homepage: 'https://www.npmjs.com/package/@qwen-code/qwen-code',
    packageOrRepo: '@qwen-code/qwen-code',
    binaryNames: ['qwen', 'qwen-code'],
    supportsDirectChinaMirror: true,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'amp',
    name: 'Sourcegraph Amp',
    category: 'npm',
    description: 'Sourcegraph Amp coding agent CLI.',
    homepage: 'https://www.npmjs.com/package/@sourcegraph/amp',
    packageOrRepo: '@sourcegraph/amp',
    binaryNames: ['amp'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'kilocode',
    name: 'Kilo Code CLI',
    category: 'npm',
    description: 'Kilo Code terminal agent CLI.',
    homepage: 'https://www.npmjs.com/package/@kilocode/cli',
    packageOrRepo: '@kilocode/cli',
    binaryNames: ['kilocode', 'kilo'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'cline',
    name: 'Cline CLI',
    category: 'npm',
    description: 'Cline autonomous coding CLI.',
    homepage: 'https://www.npmjs.com/package/cline',
    packageOrRepo: 'cline',
    binaryNames: ['cline'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'pi',
    name: 'Pi Coding Agent',
    category: 'npm',
    description: 'Mario Zechner Pi coding agent CLI.',
    homepage: 'https://www.npmjs.com/package/@mariozechner/pi-coding-agent',
    packageOrRepo: '@mariozechner/pi-coding-agent',
    binaryNames: ['pi'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'omp',
    name: 'Oh My Pi CLI',
    category: 'npm',
    description: 'Oh My Pi enhanced coding agent CLI.',
    homepage: 'https://www.npmjs.com/package/@oh-my-pi/pi-coding-agent',
    packageOrRepo: '@oh-my-pi/pi-coding-agent',
    binaryNames: ['omp'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'qoder',
    name: 'Qoder CLI',
    category: 'npm',
    description: 'Qoder AI terminal coding CLI.',
    homepage: 'https://www.npmjs.com/package/@qoder-ai/qodercli',
    packageOrRepo: '@qoder-ai/qodercli',
    binaryNames: ['qodercli', 'qoder'],
    supportsDirectChinaMirror: true,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'iflow',
    name: 'iFlow CLI',
    category: 'npm',
    description: 'iFlow AI coding assistant CLI.',
    homepage: 'https://www.npmjs.com/package/@iflow-ai/iflow-cli',
    packageOrRepo: '@iflow-ai/iflow-cli',
    binaryNames: ['iflow'],
    supportsDirectChinaMirror: true,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'factory',
    name: 'Factory Droid CLI',
    category: 'npm',
    description: 'Factory AI software engineering CLI.',
    homepage: 'https://www.npmjs.com/package/@factory/cli',
    packageOrRepo: '@factory/cli',
    binaryNames: ['droid', 'factory'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },

  // uv (2)
  {
    id: 'aider',
    name: 'Aider',
    category: 'uv',
    description: 'AI pair programming in your terminal via uv tool.',
    homepage: 'https://aider.chat',
    packageOrRepo: 'aider-chat',
    binaryNames: ['aider'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },
  {
    id: 'kimi',
    name: 'Kimi CLI',
    category: 'uv',
    description: 'Moonshot AI Kimi coding CLI via uv tool.',
    homepage: 'https://pypi.org/project/kimi-cli/',
    packageOrRepo: 'kimi-cli',
    binaryNames: ['kimi'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: false,
    readOnlyReason: null
  },

  // Desktop / App-managed read-only (5)
  {
    id: 'antigravity',
    name: 'Antigravity',
    category: 'desktop',
    description: 'Google Antigravity desktop runtime (app-managed, read-only).',
    homepage: 'https://antigravity.google',
    packageOrRepo: '%LOCALAPPDATA%\\Programs\\antigravity',
    binaryNames: ['antigravity', 'agy'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: true,
    readOnlyReason: 'Managed by the Antigravity desktop installer; read-only in CLI Manager.',
    supportsDesktopFeed: 'in-app-only',
    isGuiApp: true,
    desktopLocation: {
      envVar: 'LOCALAPPDATA',
      subPath: ['Programs', 'antigravity'],
      binaryRelPath: ['Antigravity.exe']
    }
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    category: 'desktop',
    description: 'DeepSeek Harness desktop installation (app-managed, read-only).',
    homepage: 'https://deepseek.com',
    packageOrRepo: '%LOCALAPPDATA%\\Programs\\DeepSeek Harness',
    binaryNames: ['dsh'],
    supportsDirectChinaMirror: true,
    channelOptions: [],
    readOnly: true,
    readOnlyReason: 'Managed by the DeepSeek Harness desktop installer; read-only in CLI Manager.',
    supportsDesktopFeed: 'electron-yml',
    isGuiApp: true,
    desktopLocation: {
      envVar: 'LOCALAPPDATA',
      subPath: ['Programs', 'DeepSeek Harness'],
      binaryRelPath: ['DeepSeek Harness.exe']
    }
  },
  {
    id: 'cursor',
    name: 'Cursor',
    category: 'desktop',
    description: 'Cursor IDE desktop installation (app-managed, read-only).',
    homepage: 'https://cursor.com',
    packageOrRepo: '%LOCALAPPDATA%\\Programs\\cursor',
    binaryNames: ['cursor'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: true,
    readOnlyReason: 'Managed by the Cursor desktop auto-updater; read-only in CLI Manager.',
    supportsDesktopFeed: 'cursor-api',
    releasePageUrl: 'https://cursor.com/downloads',
    isGuiApp: true,
    desktopLocation: {
      envVar: 'LOCALAPPDATA',
      subPath: ['Programs', 'cursor'],
      binaryRelPath: ['Cursor.exe']
    }
  },
  {
    id: 'codex-desktop',
    name: 'Codex Desktop (MSIX)',
    category: 'desktop',
    description: 'OpenAI Codex Desktop app (Windows Store MSIX / Codex.exe, read-only).',
    homepage: 'https://github.com/openai/codex/releases',
    packageOrRepo: 'openai/codex',
    binaryNames: ['codex'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: true,
    readOnlyReason: 'Managed by Windows Store (MSIX) / Codex Desktop.',
    githubRepo: 'openai/codex',
    supportsDesktopFeed: 'github-release',
    releasePageUrl: 'https://github.com/openai/codex/releases',
    isGuiApp: true
  },
  {
    id: 'orca-opencode',
    name: 'Orca Built-in OpenCode',
    category: 'desktop',
    description: 'Orca-managed OpenCode agent runtime (protected, read-only).',
    homepage: 'https://github.com/stablyai/orca',
    packageOrRepo: '%APPDATA%\\orca\\agent-runtimes\\opencode',
    binaryNames: ['opencode'],
    supportsDirectChinaMirror: false,
    channelOptions: [],
    readOnly: true,
    readOnlyReason: 'Managed internally by Orca agent-runtimes; never modified by CLI Manager.',
    githubRepo: 'anomalyco/opencode',
    supportsDesktopFeed: 'github-release',
    releasePageUrl: 'https://github.com/anomalyco/opencode/releases',
    isGuiApp: false,
    desktopLocation: {
      envVar: 'APPDATA',
      subPath: ['orca', 'agent-runtimes', 'opencode'],
      binaryRelPath: ['opencode.exe']
    }
  }
]

const CATALOG_MAP = new Map<string, CliCatalogEntry>(CLI_CATALOG.map((entry) => [entry.id, entry]))

export function getCatalogEntry(cliId: string): CliCatalogEntry | null {
  return CATALOG_MAP.get(cliId) ?? null
}

export function requireCatalogEntry(cliId: string): CliCatalogEntry {
  const entry = CATALOG_MAP.get(cliId)
  if (!entry) {
    throw new Error(`Unknown CLI id: ${cliId}`)
  }
  return entry
}
