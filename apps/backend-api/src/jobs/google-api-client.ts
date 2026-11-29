import { Injectable } from '@nestjs/common';
import { GoogleAuth } from 'google-auth-library';

export interface GoogleApiRequest {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  data?: unknown;
  headers?: Record<string, string>;
}

/** OAuth2 access tokens for Pub/Sub and Cloud Run job execution. */
@Injectable()
export class GoogleApiClient {
  private readonly auth = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  });

  async request<T>(request: GoogleApiRequest): Promise<T> {
    const client = await this.auth.getClient();
    const response = await client.request<T>(request);
    return response.data;
  }
}
