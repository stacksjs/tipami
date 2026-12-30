import type { SearchEngineConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * **Search Engine Options**
 *
 * Uses SearchHQ (`https://pool.searchhq.org`, zig-search driver) whenever
 * `SEARCHHQ_KEY` or `SEARCH_ENGINE_DRIVER=zig-search` is configured.
 */
export default {
  driver: env.SEARCH_ENGINE_DRIVER || (env.SEARCHHQ_KEY ? 'zig-search' : 'meilisearch'),

  meilisearch: {
    host: env.MEILISEARCH_HOST || 'http://127.0.0.1:7700',
    apiKey: env.MEILISEARCH_KEY || '',
  },

  zigSearch: {
    mode: 'server',
    url: env.SEARCHHQ_POOL_URL || (env.SEARCHHQ_KEY || env.SEARCHHQ_READ_KEY ? 'https://pool.searchhq.org' : ''),
    host: '127.0.0.1',
    port: 8108,
    protocol: 'http',
    apiKey: env.SEARCHHQ_KEY || env.SEARCHHQ_READ_KEY || '',
    namespace: '',
    dataDir: '',
  },
} satisfies SearchEngineConfig
