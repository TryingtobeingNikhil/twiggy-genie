import { defineRailway, project, service, volume } from 'railway/iac';

export default defineRailway(() => {
  const data = volume('twiggy-data', { sizeMB: 500 });
  const web = service('twiggy-genie', {
    build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
    healthcheck: '/api/health',
    healthcheckTimeout: 120,
    replicas: 1,
    env: {
      PORT: '3000',
      TRUST_PROXY: '1',
      ENABLE_EVAL_TOKENS: 'true',
      DATABASE_PATH: '/app/runtime/twiggy.sqlite',
    },
    volumeMounts: { '/app/runtime': data },
  });

  return project('twiggy-genie', { resources: [web, data] });
});
