export interface DeployArtifact {
  id: string;
  revision: string;
  sourceDir: string;
  schemaHash: string;
  specHash: string;
  verifiedAt: string;
}

export interface DeployConfig {
  sshHost: string;
  directory: string;
  projectName: string;
  port: number;
  baseUrl: string;
  environmentFile: string;
}

export interface DeploymentRecord extends DeployArtifact {
  config: DeployConfig;
  configHash: string;
  stage: "preparing" | "uploaded" | "built" | "checked" | "promoting" | "deployed" | "failed";
  previousKey?: string;
  url: string;
  updatedAt: string;
  error?: string;
  healthy?: boolean;
}

export interface DeploymentJournal {
  get(key: string): DeploymentRecord | undefined;
  put(key: string, value: DeploymentRecord): void;
}

export type DeployExec = (
  command: string, args: string[], options: { signal?: AbortSignal; timeoutMs: number },
) => Promise<{ code: number; output: string }>;
