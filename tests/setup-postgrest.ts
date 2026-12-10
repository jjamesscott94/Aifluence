import { installInMemoryPostgrest } from './in-memory-postgrest'

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://in-memory-postgrest.local'
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-placeholder'

installInMemoryPostgrest()
