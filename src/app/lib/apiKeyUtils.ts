import { supabase } from './supabaseClient';

interface ApiKeyData {
  id: string;
  usage: number;
  limit: number | null;
}

const MAX_INCREMENT_ATTEMPTS = 10;

export async function validateApiKey(apiKey: string): Promise<ApiKeyData | null> {
  try {
    const { data: apiKeyData, error: apiKeyError } = await supabase
      .from('api_keys')
      .select('id, usage, limit')
      .eq('value', apiKey)
      .maybeSingle();

    if (apiKeyError) {
      throw apiKeyError;
    }

    return apiKeyData;
  } catch (error) {
    console.error('Error validating API key:', error);
    throw error;
  }
}

function hasQuotaLeft(apiKeyData: ApiKeyData): boolean {
  return typeof apiKeyData.limit === 'number' && apiKeyData.usage < apiKeyData.limit;
}

async function fetchApiKeyById(id: string): Promise<ApiKeyData | null> {
  const { data, error } = await supabase
    .from('api_keys')
    .select('id, usage, limit')
    .eq('id', id)
    .maybeSingle();

  if (error) {
    throw error;
  }

  return data;
}

// The update only applies while the stored usage still equals the value that
// passed the quota check, so concurrent callers cannot all claim the same slot.
export async function incrementApiKeyUsage(apiKeyData: ApiKeyData): Promise<{ success: boolean; message: string }> {
  try {
    let current: ApiKeyData | null = apiKeyData;

    for (let attempt = 0; attempt < MAX_INCREMENT_ATTEMPTS && current; attempt++) {
      if (!hasQuotaLeft(current)) {
        return { success: false, message: 'Rate limit exceeded' };
      }

      const { data: updatedRows, error: updateError } = await supabase
        .from('api_keys')
        .update({ usage: current.usage + 1 })
        .eq('id', current.id)
        .eq('usage', current.usage)
        .select('id');

      if (updateError) {
        throw updateError;
      }

      if (updatedRows && updatedRows.length === 1) {
        return { success: true, message: 'Usage incremented successfully' };
      }

      current = await fetchApiKeyById(current.id);
    }

    return { success: false, message: 'Too many concurrent requests, please retry' };
  } catch (error) {
    console.error('Error incrementing API key usage:', error);
    throw error;
  }
}
