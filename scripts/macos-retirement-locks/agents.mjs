export const macosRetirementAgents = Object.freeze({
  codex: Object.freeze({
    version: '0.172.0',
    upstreamCommit: '3d86e43b075adeba2193ec5c22ac92f55afd82e6',
    source: {
      name: 'codex-rust-v0.172.0.tar.gz',
      url: 'https://codeload.github.com/openai/codex/tar.gz/refs/tags/rust-v0.172.0',
      sha256: '8a4a4bd174f87394ed7a63c8fe1bf8207d9d691468e465fe56e418018ecc5549',
    },
    vendor: {
      name: 'codex-0.172.0-darwin-arm64.tgz',
      url: 'https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-darwin-arm64.tgz',
      sha256: '49db4f169ecb69222b4bc20748e3b71eb8d8310dc497560b4ee3262cb076de51',
    },
    patchSha256: '8fadb43a2c607fb61dae7b36f1fb7af8aec66a70bb8e6462137c9288a88a2622',
    releaseLockSha256: 'ff2834a47d51e86da751649ca305150f230705193156574c97277617191a9728',
    artifactName: 'codex-0.172.0-sapilume-darwin-arm64.tgz',
  }),
  hermes: Object.freeze({
    version: '0.23.5',
    upstreamCommit: 'a428f5344f777ccafe389c79d5b09384abef1437',
    source: {
      name: 'hermes-v0.23.5.tar.gz',
      url: 'https://codeload.github.com/NousResearch/hermes-agent/tar.gz/refs/tags/v0.23.5',
      sha256: '4475ee948e831245b11a339fa08811ab471bd487ee503c7b31bc3200493820b8',
    },
    patchSha256: '59c01cdefe898a7d8e8f4b21d4c5ad781fc61de4197eda8e972531f21e085ee4',
    artifactName: 'hermes-0.23.5-sapilume-darwin-arm64.tar.gz',
  }),
});
