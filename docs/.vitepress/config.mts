import { defineConfig } from 'vitepress';

const repo = 'https://github.com/Aja-s-Org/EchoForge';

export default defineConfig({
  title: 'EchoForge',
  description:
    'Clone a voice from a short recording: API, components and deployment.',
  base: '/EchoForge/',
  cleanUrls: true,
  lastUpdated: true,
  appearance: 'dark',
  head: [
    [
      'link',
      { rel: 'icon', type: 'image/svg+xml', href: '/EchoForge/favicon.svg' },
    ],
  ],
  srcExclude: ['**/README.md'],
  themeConfig: {
    logo: '/logo.svg',
    search: { provider: 'local' },
    socialLinks: [{ icon: 'github', link: repo }],
    editLink: {
      pattern: `${repo}/edit/main/docs/:path`,
      text: 'Edit this page on GitHub',
    },
    outline: { level: [2, 3] },
    footer: {
      message:
        'Released under the ISC licence. Chatterbox code and model weights are MIT.',
    },
    nav: [
      { text: 'Guide', link: '/guide/overview', activeMatch: '/guide/' },
      { text: 'API', link: '/api/', activeMatch: '/api/' },
      {
        text: 'Components',
        link: '/components/backend-api',
        activeMatch: '/components/',
      },
      { text: 'Deploy', link: '/deploy/', activeMatch: '/deploy/' },
      {
        text: 'More',
        items: [
          { text: 'Performance', link: '/performance/' },
          { text: 'Testing and coverage', link: '/contributing/testing' },
          { text: 'Contributing', link: '/contributing/releases' },
          { text: 'Design', link: '/design/' },
          { text: 'Changelog', link: `${repo}/blob/main/CHANGELOG.md` },
        ],
      },
    ],
    sidebar: {
      '/guide/': [
        {
          text: 'Guide',
          items: [
            { text: 'Overview', link: '/guide/overview' },
            { text: 'Quick start', link: '/guide/quick-start' },
            { text: 'Architecture', link: '/guide/architecture' },
          ],
        },
      ],
      '/api/': [
        {
          text: 'Using the API',
          items: [
            { text: 'Introduction', link: '/api/' },
            { text: 'Clone a voice', link: '/api/clone-a-voice' },
            { text: 'Web sessions', link: '/api/web-sessions' },
            { text: 'Accounts', link: '/api/accounts' },
            { text: 'Clone history', link: '/api/history' },
            { text: 'Credits', link: '/api/credits' },
          ],
        },
        {
          text: 'Reference',
          items: [
            { text: 'Endpoints', link: '/api/reference' },
            { text: 'Admin and internal routes', link: '/api/admin' },
            { text: 'Configuration', link: '/api/configuration' },
          ],
        },
      ],
      '/components/': [
        {
          text: 'Components',
          items: [
            { text: 'Backend API', link: '/components/backend-api' },
            { text: 'Job store', link: '/components/job-store' },
            { text: 'Voice inference', link: '/components/voice-inference' },
            { text: 'Web app', link: '/components/web-app' },
            { text: 'Storage utils', link: '/components/storage-utils' },
            {
              text: 'Voice cloning addon',
              link: '/components/voice-cloning-addon',
            },
          ],
        },
      ],
      '/deploy/': [
        {
          text: 'Deploy',
          items: [{ text: 'Overview', link: '/deploy/' }],
        },
        {
          text: 'AWS',
          items: [
            { text: 'Overview', link: '/deploy/aws/' },
            { text: 'One-time setup', link: '/deploy/aws/setup' },
            { text: 'Release and deploy', link: '/deploy/aws/release' },
            { text: 'Storage and uploads', link: '/deploy/aws/storage' },
            { text: 'Web sessions', link: '/deploy/aws/web-sessions' },
            { text: 'Accounts', link: '/deploy/aws/accounts' },
            {
              text: 'Clone-finished emails',
              link: '/deploy/aws/notifications',
            },
            { text: 'Web hosting', link: '/deploy/aws/hosting' },
            { text: 'GPU on ECS', link: '/deploy/aws/gpu' },
            { text: 'Sizing and cost', link: '/deploy/aws/cost' },
            { text: 'Teardown', link: '/deploy/aws/teardown' },
          ],
        },
        {
          text: 'Google Cloud (shelved)',
          items: [
            { text: 'Overview', link: '/deploy/gcp' },
            { text: 'One-time setup', link: '/deploy/setup' },
            { text: 'Release and deploy', link: '/deploy/release' },
            { text: 'Storage and uploads', link: '/deploy/storage' },
            { text: 'Web sessions', link: '/deploy/web-sessions' },
            { text: 'Web hosting', link: '/deploy/hosting' },
            { text: 'GPU on Vertex AI', link: '/deploy/gpu' },
            { text: 'Sizing and cost', link: '/deploy/cost' },
            { text: 'Teardown', link: '/deploy/teardown' },
          ],
        },
      ],
      '/performance/': [
        {
          text: 'Performance',
          items: [
            { text: 'Measurements', link: '/performance/' },
            {
              text: 'Chatterbox evaluation',
              link: '/performance/chatterbox-evaluation',
            },
          ],
        },
      ],
      '/contributing/': [
        {
          text: 'Contributing',
          items: [
            { text: 'Testing and coverage', link: '/contributing/testing' },
            { text: 'Releases', link: '/contributing/releases' },
            { text: 'CI/CD switches', link: '/contributing/ci-cd' },
            { text: 'This site', link: '/contributing/docs-site' },
          ],
        },
      ],
      '/design/': [
        {
          text: 'Design',
          items: [{ text: 'Wireframes and brand', link: '/design/' }],
        },
      ],
    },
  },
});
