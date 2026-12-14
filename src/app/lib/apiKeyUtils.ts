import { supabase } from './supabaseClient';

interface ApiKeyData {
  id: string;
  usage: number;
  limit: number;
}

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

const MAX_USAGE_UPDATE_ATTEMPTS = 5;

export async function incrementApiKeyUsage(apiKeyData: ApiKeyData): Promise<{ success: boolean; message: string }> {
  try {
    let current: ApiKeyData | null = apiKeyData;

    for (let attempt = 0; attempt < MAX_USAGE_UPDATE_ATTEMPTS; attempt++) {
      if (!current) {
        return { success: false, message: 'Invalid API key' };
      }
      if (current.usage >= current.limit) {
        return { success: false, message: 'Rate limit exceeded' };
      }

      // Compare-and-swap on usage so concurrent requests cannot all spend the same remaining quota.
      const { data: updated, error: updateError } = await supabase
        .from('api_keys')
        .update({ usage: current.usage + 1 })
        .eq('id', current.id)
        .eq('usage', current.usage)
        .select('id');

      if (updateError) {
        throw updateError;
      }

      if (updated && updated.length > 0) {
        return { success: true, message: 'Usage incremented successfully' };
      }

      const { data: latest, error: readError } = await supabase
        .from('api_keys')
        .select('id, usage, limit')
        .eq('id', current.id)
        .maybeSingle();

      if (readError) {
        throw readError;
      }

      current = latest;
    }

    return { success: false, message: 'Too many concurrent requests for this API key' };
  } catch (error) {
    console.error('Error incrementing API key usage:', error);
    throw error;
  }
}