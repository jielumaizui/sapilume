import { authenticatedClient } from '../../api/authenticated-client';

export async function dismissNeedsAttention(issueId: string): Promise<void> {
  await authenticatedClient.postJson('/api/v1/needs-attention/dismiss', { issueId });
}
