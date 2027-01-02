import { apiSuccess } from '@/lib/api';

export const GET = () => {
  return apiSuccess({
    status: 'ok',
    service: 'paalmoney',
    timestamp: new Date().toISOString(),
  });
};
