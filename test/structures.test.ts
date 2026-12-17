import { describe, expect, it } from "vitest";
import { detectLanguage } from "../src/graph/languages.js";
import { extractFile } from "../src/graph/extractor.js";
import {
  classifyYaml,
  extractDockerfile,
  extractHcl,
  extractMakefile,
  extractYaml,
} from "../src/graph/structures.js";
import type { ExtractedFile } from "../src/graph/types.js";

function names(file: ExtractedFile): string[] {
  return file.symbols.map((symbol) => symbol.name);
}

function symbol(file: ExtractedFile, name: string) {
  return file.symbols.find((entry) => entry.name === name);
}

function edgeTargets(
  file: ExtractedFile,
  kind: string,
  sourceName?: string
): string[] {
  const source = sourceName
    ? file.symbols.find((entry) => entry.name === sourceName)?.qualified
    : undefined;
  return file.edges
    .filter(
      (edge) =>
        edge.kind === kind && (sourceName === undefined || edge.src === source)
    )
    .map((edge) => edge.target);
}

describe("language detection", () => {
  it("recognises configuration extensions", () => {
    expect(detectLanguage("infra/main.tf")).toBe("terraform");
    expect(detectLanguage("infra/prod.tfvars")).toBe("terraform");
    expect(detectLanguage("infra/terragrunt.hcl")).toBe("hcl");
    expect(detectLanguage(".github/workflows/ci.yml")).toBe("yaml");
    expect(detectLanguage("docker-compose.yaml")).toBe("yaml");
    expect(detectLanguage("rules.mk")).toBe("make");
  });

  it("recognises Docker and Make filenames without an extension", () => {
    expect(detectLanguage("Dockerfile")).toBe("dockerfile");
    expect(detectLanguage("docker/Dockerfile.dev")).toBe("dockerfile");
    expect(detectLanguage("app.dockerfile")).toBe("dockerfile");
    expect(detectLanguage("Containerfile")).toBe("dockerfile");
    expect(detectLanguage("Containerfile.prod")).toBe("dockerfile");
    expect(detectLanguage("Makefile")).toBe("make");
    expect(detectLanguage("makefile")).toBe("make");
    expect(detectLanguage("GNUmakefile")).toBe("make");
  });

  it("keeps unknown files unknown", () => {
    expect(detectLanguage("README.md")).toBeNull();
    expect(detectLanguage("data.txt")).toBeNull();
  });
});

describe("YAML classification", () => {
  it("classifies GitHub Actions by on + jobs", () => {
    expect(
      classifyYaml("name: CI\non:\n  push:\njobs:\n  build:\n    runs-on: ubuntu-latest\n")
    ).toBe("github-actions");
  });

  it("classifies Kubernetes by apiVersion + kind", () => {
    expect(
      classifyYaml("apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: settings\n")
    ).toBe("kubernetes");
  });

  it("classifies Docker Compose by services", () => {
    expect(classifyYaml("services:\n  web:\n    image: nginx\n")).toBe(
      "docker-compose"
    );
  });

  it("falls back to generic YAML", () => {
    expect(classifyYaml("name: example\nsettings:\n  nested: true\n")).toBe("yaml");
    expect(classifyYaml("jobs:\n  build: {}\n")).toBe("yaml");
  });

  it("tolerates malformed YAML", () => {
    const source = "foo: [bar\n  baz: qux\n\t- broken\n";
    expect(() => classifyYaml(source)).not.toThrow();
    expect(classifyYaml(source)).toBe("yaml");
    const extracted = extractYaml("broken.yaml", source);
    expect(extracted.language).toBe("yaml");
    expect(names(extracted)).toContain("foo");
  });
});

describe("GitHub Actions extraction", () => {
  const source = [
    "name: CI",
    "",
    "on:",
    "  push:",
    "    branches: [main]",
    "",
    "jobs:",
    "  build:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Checkout",
    "        uses: actions/checkout@v4",
    "      - name: Test",
    "        run: npm test",
    "      - name: Local setup",
    "        uses: ./.github/actions/setup",
    "  deploy:",
    "    needs: [build]",
    "    uses: ./.github/workflows/release.yml",
    "",
  ].join("\n");

  it("extracts the workflow, jobs and relevant steps", () => {
    const file = extractYaml(".github/workflows/ci.yml", source);
    expect(file.language).toBe("github-actions");
    expect(names(file)).toEqual([
      "CI",
      "job.build",
      "step.1",
      "step.2",
      "step.3",
      "job.deploy",
    ]);
    expect(symbol(file, "CI")?.kind).toBe("workflow");
    expect(symbol(file, "job.build")?.kind).toBe("job");
    expect(symbol(file, "step.1")?.kind).toBe("step");
    expect(symbol(file, "step.1")?.qualified).toBe(
      ".github/workflows/ci.yml::job.build.step.1"
    );
  });

  it("links needs between jobs", () => {
    const file = extractYaml(".github/workflows/ci.yml", source);
    expect(edgeTargets(file, "references", "job.deploy")).toEqual(["job.build"]);
  });

  it("records action uses and resolves local actions", () => {
    const file = extractYaml(".github/workflows/ci.yml", source);
    expect(edgeTargets(file, "imports", "step.1")).toEqual([
      "actions/checkout@v4",
    ]);
    const local = file.edges.find(
      (edge) => edge.target === "./.github/actions/setup"
    );
    expect(local?.targetFile).toBe(".github/actions/setup");
    const reusable = file.edges.find(
      (edge) => edge.target === "./.github/workflows/release.yml"
    );
    expect(reusable?.src).toBe(".github/workflows/ci.yml::job.deploy");
    expect(reusable?.targetFile).toBe(".github/workflows/release.yml");
  });

  it("falls back to the file name when the workflow has no name", () => {
    const file = extractYaml(
      ".github/workflows/unloved.yml",
      "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n"
    );
    expect(names(file)[0]).toBe("unloved");
  });
});

describe("Kubernetes extraction", () => {
  const source = [
    "apiVersion: apps/v1",
    "kind: Deployment",
    "metadata:",
    "  name: web",
    "  namespace: prod",
    "spec:",
    "  replicas: 2",
    "---",
    "apiVersion: v1",
    "kind: ConfigMap",
    "metadata:",
    "  name: settings",
    "data:",
    "  key: value",
    "",
  ].join("\n");

  it("extracts namespaced resources across documents", () => {
    const file = extractYaml("k8s/app.yaml", source);
    expect(file.language).toBe("kubernetes");
    expect(names(file)).toEqual([
      "Deployment/prod/web",
      "ConfigMap/settings",
    ]);
    expect(file.symbols.every((entry) => entry.kind === "resource")).toBe(true);
  });

  it("gives each resource a document span", () => {
    const file = extractYaml("k8s/app.yaml", source);
    const deployment = symbol(file, "Deployment/prod/web")!;
    const configMap = symbol(file, "ConfigMap/settings")!;
    expect(deployment.startLine).toBe(1);
    expect(deployment.endLine).toBe(7);
    expect(configMap.startLine).toBe(9);
    expect(configMap.endLine).toBeGreaterThanOrEqual(12);
  });
});

describe("Docker Compose extraction", () => {
  it("extracts services and list-form depends_on", () => {
    const source = [
      "services:",
      "  web:",
      "    image: nginx",
      "    depends_on:",
      "      - db",
      "      - cache",
      "  db:",
      "    image: postgres",
      "  cache:",
      "    image: redis",
      "",
    ].join("\n");
    const file = extractYaml("docker-compose.yml", source);
    expect(file.language).toBe("docker-compose");
    expect(names(file)).toEqual(["service.web", "service.db", "service.cache"]);
    expect(edgeTargets(file, "references", "service.web")).toEqual([
      "service.db",
      "service.cache",
    ]);
  });

  it("supports inline and mapping-form depends_on", () => {
    const inline = extractYaml(
      "compose.yml",
      "services:\n  api:\n    depends_on: [db]\n  db:\n    image: postgres\n"
    );
    expect(edgeTargets(inline, "references", "service.api")).toEqual([
      "service.db",
    ]);

    const mapping = extractYaml(
      "compose.yml",
      [
        "services:",
        "  api:",
        "    depends_on:",
        "      db:",
        "        condition: service_healthy",
        "  db:",
        "    image: postgres",
        "",
      ].join("\n")
    );
    expect(edgeTargets(mapping, "references", "service.api")).toEqual([
      "service.db",
    ]);
  });

  it("treats a file without services as generic YAML", () => {
    const file = extractYaml("compose.yml", "version: '3'\nname: app\n");
    expect(file.language).toBe("yaml");
    expect(names(file)).toEqual(["version", "name"]);
  });
});

describe("generic YAML extraction", () => {
  it("indexes only top-level keys as fields", () => {
    const file = extractYaml(
      "config/settings.yaml",
      "name: example\nversion: 1\nsettings:\n  nested: true\n"
    );
    expect(file.language).toBe("yaml");
    expect(names(file)).toEqual(["name", "version", "settings"]);
    expect(file.symbols.every((entry) => entry.kind === "field")).toBe(true);
    expect(names(file)).not.toContain("nested");
  });
});

describe("Terraform / HCL extraction", () => {
  const source = [
    "# A commented-out resource must not appear.",
    '# resource "aws_instance" "ghost" {}',
    "",
    "/*",
    'resource "aws_instance" "also_ghost" {',
    "}",
    "*/",
    "",
    'variable "region" {',
    "  type    = string",
    '  default = "us-east-1"',
    "}",
    "",
    "locals {",
    '  name_prefix = "app-${var.region}"',
    "  nested = {",
    '    ignored = "value"',
    "  }",
    "  tags = {",
    '    Name = "${local.name_prefix}-web"',
    "  }",
    "}",
    "",
    'resource "aws_vpc" "main" {',
    '  cidr_block = "10.0.0.0/16"',
    "}",
    "",
    'resource "aws_instance" "web" {',
    "  ami       = data.aws_ami.ubuntu.id",
    "  subnet_id = aws_subnet.public.id",
    "  vpc_id    = aws_vpc.main.id",
    "  tags = {",
    '    Name = "${local.name_prefix}-web"',
    "  }",
    "  depends_on = [aws_vpc.main]",
    "  user_data = <<-EOF",
    "    echo ${var.region}",
    "    ${aws_vpc.main.id}",
    "  EOF",
    "}",
    "",
    'data "aws_ami" "ubuntu" {',
    "  most_recent = true",
    "}",
    "",
    'output "vpc_id" {',
    "  value = aws_vpc.main.id",
    "}",
    "",
    'module "network" {',
    '  source = "./modules/network"',
    "}",
    "",
  ].join("\n");

  it("extracts resources, data, variables, outputs, modules and locals", () => {
    const file = extractHcl("infra/main.tf", source);
    expect(file.language).toBe("terraform");
    expect(names(file)).toEqual([
      "variable.region",
      "locals.name_prefix",
      "locals.nested",
      "locals.tags",
      "aws_vpc.main",
      "aws_instance.web",
      "data.aws_ami.ubuntu",
      "output.vpc_id",
      "module.network",
    ]);
    expect(symbol(file, "aws_vpc.main")?.kind).toBe("resource");
    expect(symbol(file, "data.aws_ami.ubuntu")?.kind).toBe("data");
    expect(symbol(file, "variable.region")?.kind).toBe("variable");
    expect(symbol(file, "output.vpc_id")?.kind).toBe("output");
    expect(symbol(file, "module.network")?.kind).toBe("module");
    expect(symbol(file, "locals.name_prefix")?.kind).toBe("locals");
  });

  it("ignores commented-out declarations and nested locals keys", () => {
    const file = extractHcl("infra/main.tf", source);
    expect(names(file)).not.toContain("aws_instance.ghost");
    expect(names(file)).not.toContain("aws_instance.also_ghost");
    expect(names(file)).not.toContain("locals.ignored");
    expect(names(file)).not.toContain("locals.Name");
  });

  it("keeps a body span for multi-line blocks", () => {
    const file = extractHcl("infra/main.tf", source);
    const instance = symbol(file, "aws_instance.web")!;
    expect(instance.endLine).toBeGreaterThan(instance.startLine);
    expect(instance.endLine).toBe(40);
  });

  it("records variable, local, data and resource references", () => {
    const file = extractHcl("infra/main.tf", source);
    expect(new Set(edgeTargets(file, "references", "locals.name_prefix"))).toEqual(
      new Set(["variable.region"])
    );
    expect(new Set(edgeTargets(file, "references", "locals.tags"))).toEqual(
      new Set(["locals.name_prefix"])
    );
    expect(new Set(edgeTargets(file, "references", "aws_instance.web"))).toEqual(
      new Set([
        "data.aws_ami.ubuntu",
        "aws_subnet.public",
        "aws_vpc.main",
        "locals.name_prefix",
      ])
    );
    expect(edgeTargets(file, "references", "output.vpc_id")).toEqual([
      "aws_vpc.main",
    ]);
  });

  it("records module sources as imports", () => {
    const file = extractHcl("infra/main.tf", source);
    const imports = file.edges.filter((edge) => edge.kind === "imports");
    expect(imports).toHaveLength(1);
    expect(imports[0].target).toBe("./modules/network");
    expect(imports[0].targetFile).toBe("infra/modules/network");
  });

  it("does not create locals from nested one-line objects", () => {
    const file = extractHcl(
      "infra/inline.tf",
      'locals { name = "app", tags = { a = 1, b = 2 } }\n'
    );
    expect(names(file)).toEqual(["locals.name", "locals.tags"]);
  });

  it("extracts tfvars attributes without colliding with variable blocks", () => {
    const file = extractHcl(
      "infra/prod.tfvars",
      'region = "us-east-1"\ninstance_count = 2\n'
    );
    expect(file.language).toBe("terraform");
    expect(names(file)).toEqual(["tfvars.region", "tfvars.instance_count"]);
    expect(file.symbols.every((entry) => entry.kind === "variable")).toBe(true);
  });

  it("indexes plain HCL top-level attributes as fields", () => {
    const file = extractHcl(
      "terragrunt.hcl",
      'include "root" { path = find_in_parent_folders() }\ninputs = {}\n'
    );
    expect(file.language).toBe("hcl");
    expect(names(file)).toContain("inputs");
    expect(symbol(file, "inputs")?.kind).toBe("field");
  });
});

describe("Dockerfile extraction", () => {
  const source = [
    "# syntax=docker/dockerfile:1",
    "FROM alpine:3.20 AS base",
    "RUN echo base",
    "",
    "FROM node:20 AS builder",
    "COPY --from=base /etc/ssl /etc/ssl",
    "COPY package*.json ./",
    "RUN npm ci",
    "",
    "FROM nginx:alpine",
    "COPY --from=builder /app/dist /usr/share/nginx/html",
    "RUN --mount=type=cache,from=builder,target=/cache echo ok",
    "COPY --from=0 /etc/passwd /tmp/passwd",
    "",
  ].join("\n");

  it("extracts stages and their spans", () => {
    const file = extractDockerfile("Dockerfile", source);
    expect(file.language).toBe("dockerfile");
    expect(names(file)).toEqual(["base", "builder", "nginx:alpine"]);
    expect(file.symbols.every((entry) => entry.kind === "stage")).toBe(true);
    expect(symbol(file, "base")?.startLine).toBe(2);
    expect(symbol(file, "base")?.endLine).toBe(3);
    expect(symbol(file, "builder")?.startLine).toBe(5);
  });

  it("records COPY --from and RUN --mount references", () => {
    const file = extractDockerfile("Dockerfile", source);
    expect(new Set(edgeTargets(file, "references", "builder"))).toEqual(
      new Set(["base"])
    );
    expect(new Set(edgeTargets(file, "references", "nginx:alpine"))).toEqual(
      new Set(["builder", "base"])
    );
  });

  it("handles continuation lines and comment-only files", () => {
    const continued = extractDockerfile(
      "Containerfile",
      "FROM alpine AS build\nRUN echo one \\\n  && echo two\n"
    );
    expect(names(continued)).toEqual(["build"]);

    const empty = extractDockerfile("Dockerfile", "# only comments\n\n");
    expect(empty.language).toBe("dockerfile");
    expect(empty.symbols).toEqual([]);
  });
});

describe("Makefile extraction", () => {
  const source = [
    "CC := gcc",
    "OUT = app",
    "",
    ".PHONY: all clean",
    "",
    "all: build test",
    "",
    "build: main.o util.o",
    "\t$(CC) -o app main.o util.o",
    "",
    "test: build",
    "\t./run-tests",
    "",
    "main.o: main.c",
    "\t$(CC) -c main.c",
    "",
    "include config.mk",
    "",
  ].join("\n");

  it("extracts targets and ignores assignments and special targets", () => {
    const file = extractMakefile("Makefile", source);
    expect(file.language).toBe("make");
    expect(names(file)).toEqual(["all", "build", "test", "main.o"]);
    expect(file.symbols.every((entry) => entry.kind === "target")).toBe(true);
    expect(names(file)).not.toContain("CC");
    expect(names(file)).not.toContain(".PHONY");
  });

  it("records prerequisites and include directives", () => {
    const file = extractMakefile("Makefile", source);
    expect(edgeTargets(file, "references", "all")).toEqual(["build", "test"]);
    expect(edgeTargets(file, "references", "build")).toEqual([
      "main.o",
      "util.o",
    ]);
    expect(edgeTargets(file, "references", "test")).toEqual(["build"]);
    const included = file.edges.find((edge) => edge.kind === "imports");
    expect(included?.target).toBe("config.mk");
    expect(included?.targetFile).toBe("config.mk");
  });

  it("joins continued prerequisite lists", () => {
    const file = extractMakefile(
      "Makefile",
      "all: build \\\n     test\n\nbuild:\n\techo build\n\ntest:\n\techo test\n"
    );
    expect(edgeTargets(file, "references", "all")).toEqual(["build", "test"]);
  });

  it("supports GNUmakefile and double-colon rules", () => {
    const file = extractMakefile(
      "GNUmakefile",
      "install:: build\n\techo install\n\nbuild:\n\techo build\n"
    );
    expect(names(file)).toEqual(["install", "build"]);
    expect(edgeTargets(file, "references", "install")).toEqual(["build"]);
  });
});

describe("extractFile dispatch", () => {
  it("routes each configuration language to its structural extractor", () => {
    expect(extractFile("Dockerfile", "FROM alpine\n").language).toBe("dockerfile");
    expect(extractFile("Makefile", "all:\n").language).toBe("make");
    expect(extractFile("infra/main.tf", 'variable "x" {}\n').language).toBe(
      "terraform"
    );
    expect(
      extractFile(".github/workflows/ci.yml", "on: push\njobs: {}\n").language
    ).toBe("github-actions");
    expect(
      extractFile("k8s.yaml", "apiVersion: v1\nkind: Pod\n").language
    ).toBe("kubernetes");
    expect(
      extractFile("compose.yaml", "services:\n  web:\n").language
    ).toBe("docker-compose");
  });

  it("keeps Tier A and the generic heuristic intact", () => {
    const ts = extractFile("src/a.ts", "export function alpha() {}\n");
    expect(ts.language).toBe("typescript");
    expect(names(ts)).toEqual(["alpha"]);

    const go = extractFile("main.go", "package main\nfunc main() {}\n");
    expect(go.language).toBe("go");
    expect(names(go)).toEqual(["main"]);
  });
});
