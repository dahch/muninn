/**
 * Structural extraction for the code graph.
 *
 * Tier A uses the TypeScript compiler for TypeScript/JavaScript: precise spans,
 * imports, heritage and local call sites. Every other language gets a
 * grammar-free heuristic scan (Tier C) so a project is never a blank graph. Both
 * produce the same shape and every edge carries its confidence.
 */
import path from "node:path";
import ts from "typescript";
import {
  detectLanguage,
  normalizePath,
  isGeneratedFile,
  isTestFile,
} from "./languages.js";
import { collectDoc, makeBuilder, MAX_SIGNATURE } from "./extract-util.js";
import {
  extractDockerfile,
  extractHcl,
  extractMakefile,
  extractYaml,
} from "./structures.js";
import type {
  CodeEdgeKind,
  CodeSymbolKind,
  ExtractedEdge,
  ExtractedFile,
  ExtractedSymbol,
} from "./types.js";

const MAX_SYMBOLS_PER_FILE = 4_000;
const MAX_EDGES_PER_FILE = 4_000;

// ---------------------------------------------------------------------------
// Tier A — TypeScript / JavaScript
// ---------------------------------------------------------------------------

function resolveRelativeSpecifier(fromPath: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  // Keep the specifier as written (minus a redundant `./`); the indexer tries
  // the real extensions, so a JavaScript project is not mapped to `.ts`.
  return normalizePath(path.join(path.dirname(fromPath), specifier));
}

const TS_CALL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "function",
  "return",
  "typeof",
  "new",
  "super",
  "import",
  "require",
  "constructor",
]);

export function extractTypeScript(
  filePath: string,
  sourceText: string
): ExtractedFile {
  const language = detectLanguage(filePath) ?? "typescript";
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false
  );
  const rawLines = sourceText.split(/\r?\n/);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const { qualify } = makeBuilder(filePath);
  const lineOf = (pos: number): number =>
    sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
  const signatureOf = (node: ts.Node): string =>
    sourceText
      .slice(node.getStart(sourceFile), node.getEnd())
      .split("\n")[0]
      .slice(0, MAX_SIGNATURE)
      .trim();

  function addSymbol(
    node: ts.Node,
    name: string,
    kind: CodeSymbolKind,
    parentName: string | null,
    isExported: boolean,
    startNode: ts.Node = node
  ): string {
    const startLine = lineOf(startNode.getStart(sourceFile));
    const symbol: ExtractedSymbol = {
      name,
      kind,
      startLine,
      endLine: lineOf(node.getEnd()),
      startCol: sourceFile.getLineAndCharacterOfPosition(startNode.getStart(sourceFile)).character,
      signature: signatureOf(startNode),
      doc: collectDoc(rawLines, startLine),
      isExported,
      parentName,
      visibility: hasPrivateModifier(node) ? "private" : isExported ? "public" : "internal",
    };
    symbol.qualified = qualify(symbol);
    symbols.push(symbol);
    edges.push({
      src: filePath,
      kind: "contains",
      target: symbol.qualified!,
      targetFile: filePath,
      line: startLine,
      confidence: "exact",
    });
    return symbol.qualified!;
  }

  function hasPrivateModifier(node: ts.Node): boolean {
    if (!ts.canHaveModifiers(node)) return false;
    return Boolean(
      ts
        .getModifiers(node)
        ?.some(
          (modifier) =>
            modifier.kind === ts.SyntaxKind.PrivateKeyword ||
            modifier.kind === ts.SyntaxKind.ProtectedKeyword
        )
    );
  }

  function isExportedNode(node: ts.Node): boolean {
    if (!ts.canHaveModifiers(node)) return false;
    return Boolean(
      ts
        .getModifiers(node)
        ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    );
  }

  interface ValueBinding {
    name: string;
    targetFile?: string | null;
  }

  interface Scope {
    values: Map<string, ValueBinding>;
    objects: Map<string, Map<string, ValueBinding>>;
    namespaces: Map<string, string | null>;
  }

  const scopes: Scope[] = [
    { values: new Map(), objects: new Map(), namespaces: new Map() },
  ];

  function currentScope(): Scope {
    return scopes[scopes.length - 1]!;
  }

  function pushScope(): void {
    scopes.push({ values: new Map(), objects: new Map(), namespaces: new Map() });
  }

  function popScope(): void {
    if (scopes.length > 1) scopes.pop();
  }

  function registerValue(name: string, binding: ValueBinding): void {
    const scope = currentScope();
    scope.objects.delete(name);
    scope.namespaces.delete(name);
    scope.values.set(name, binding);
  }

  function registerObject(name: string, properties: Map<string, ValueBinding>): void {
    const scope = currentScope();
    scope.values.delete(name);
    scope.namespaces.delete(name);
    scope.objects.set(name, properties);
  }

  function registerNamespace(name: string, targetFile: string | null): void {
    const scope = currentScope();
    scope.values.delete(name);
    scope.objects.delete(name);
    scope.namespaces.set(name, targetFile);
  }

  function lookupValue(name: string): ValueBinding | null {
    for (let index = scopes.length - 1; index >= 0; index--) {
      const scope = scopes[index]!;
      if (scope.objects.has(name) || scope.namespaces.has(name)) return null;
      const binding = scope.values.get(name);
      if (binding) return binding;
    }
    return null;
  }

  function lookupObject(name: string): Map<string, ValueBinding> | null {
    for (let index = scopes.length - 1; index >= 0; index--) {
      const scope = scopes[index]!;
      if (scope.values.has(name) || scope.namespaces.has(name)) return null;
      const object = scope.objects.get(name);
      if (object) return object;
    }
    return null;
  }

  function lookupNamespace(name: string): string | null | undefined {
    for (let index = scopes.length - 1; index >= 0; index--) {
      const scope = scopes[index]!;
      if (scope.values.has(name) || scope.objects.has(name)) return undefined;
      if (scope.namespaces.has(name)) return scope.namespaces.get(name);
    }
    return undefined;
  }

  function unwrapExpression(expression: ts.Expression): ts.Expression {
    let current = expression;
    while (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      current = current.expression;
    }
    return current;
  }

  function propertyNameText(name: ts.PropertyName): string | null {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
      return name.text;
    }
    if (ts.isComputedPropertyName(name)) {
      const value = unwrapExpression(name.expression);
      if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
        return value.text;
      }
    }
    return null;
  }

  function staticElementName(expression: ts.Expression): string | null {
    const value = unwrapExpression(expression);
    if (
      ts.isStringLiteral(value) ||
      ts.isNoSubstitutionTemplateLiteral(value) ||
      ts.isNumericLiteral(value)
    ) {
      return value.text;
    }
    return null;
  }

  function resolvePropertyBinding(
    base: ts.Expression,
    name: string
  ): ValueBinding | null {
    const unwrapped = unwrapExpression(base);
    if (!ts.isIdentifier(unwrapped)) return null;
    const object = lookupObject(unwrapped.text);
    if (object) return object.get(name) ?? null;
    const namespaceFile = lookupNamespace(unwrapped.text);
    if (namespaceFile !== undefined) return { name, targetFile: namespaceFile };
    return null;
  }

  function resolveValueExpression(expression: ts.Expression): ValueBinding | null {
    const expr = unwrapExpression(expression);
    if (ts.isIdentifier(expr)) return lookupValue(expr.text);
    if (ts.isPropertyAccessExpression(expr)) {
      return resolvePropertyBinding(expr.expression, expr.name.text);
    }
    if (ts.isElementAccessExpression(expr)) {
      const name = staticElementName(expr.argumentExpression);
      if (name) return resolvePropertyBinding(expr.expression, name);
    }
    return null;
  }

  function collectObjectLiteral(
    literal: ts.ObjectLiteralExpression
  ): Map<string, ValueBinding> | null {
    const properties = new Map<string, ValueBinding>();
    for (const property of literal.properties) {
      if (ts.isPropertyAssignment(property)) {
        const name = propertyNameText(property.name);
        if (!name) continue;
        const binding = resolveValueExpression(property.initializer);
        if (binding) properties.set(name, binding);
      } else if (ts.isShorthandPropertyAssignment(property)) {
        const binding = lookupValue(property.name.text);
        if (binding) properties.set(property.name.text, binding);
      } else if (ts.isSpreadAssignment(property)) {
        const spread = resolveObjectExpression(property.expression);
        if (spread) {
          for (const [key, binding] of spread) properties.set(key, binding);
        }
      }
    }
    return properties.size > 0 ? properties : null;
  }

  function resolveObjectExpression(
    expression: ts.Expression
  ): Map<string, ValueBinding> | null {
    const expr = unwrapExpression(expression);
    if (ts.isObjectLiteralExpression(expr)) return collectObjectLiteral(expr);
    if (ts.isIdentifier(expr)) {
      const object = lookupObject(expr.text);
      if (object) return new Map(object);
    }
    return null;
  }

  type DestructuringSource =
    | { kind: "namespace"; targetFile: string | null }
    | { kind: "object"; properties: Map<string, ValueBinding> };

  function resolveDestructuringSource(
    expression: ts.Expression
  ): DestructuringSource | null {
    const expr = unwrapExpression(expression);
    if (ts.isIdentifier(expr)) {
      const namespaceFile = lookupNamespace(expr.text);
      if (namespaceFile !== undefined) {
        return { kind: "namespace", targetFile: namespaceFile };
      }
      const object = lookupObject(expr.text);
      if (object) return { kind: "object", properties: object };
      return null;
    }
    if (ts.isObjectLiteralExpression(expr)) {
      const properties = collectObjectLiteral(expr);
      if (properties) return { kind: "object", properties };
    }
    return null;
  }

  function analyzeVariableDeclaration(declaration: ts.VariableDeclaration): void {
    const initializer = declaration.initializer;
    if (!initializer) return;
    if (ts.isIdentifier(declaration.name)) {
      const binding = resolveValueExpression(initializer);
      if (binding) {
        registerValue(declaration.name.text, binding);
        return;
      }
      const object = resolveObjectExpression(initializer);
      if (object) registerObject(declaration.name.text, object);
      return;
    }
    if (ts.isObjectBindingPattern(declaration.name)) {
      const source = resolveDestructuringSource(initializer);
      if (!source) return;
      for (const element of declaration.name.elements) {
        if (element.dotDotDotToken) continue;
        if (!ts.isIdentifier(element.name)) continue;
        const propertyName = element.propertyName
          ? propertyNameText(element.propertyName) ?? element.name.text
          : element.name.text;
        let binding: ValueBinding | null = null;
        if (source.kind === "namespace") {
          binding = { name: propertyName, targetFile: source.targetFile };
        } else {
          binding = source.properties.get(propertyName) ?? null;
        }
        if (binding) registerValue(element.name.text, binding);
      }
    }
  }

  function registerImportBindings(node: ts.ImportDeclaration): void {
    if (!ts.isStringLiteral(node.moduleSpecifier)) return;
    const targetFile = resolveRelativeSpecifier(filePath, node.moduleSpecifier.text);
    const clause = node.importClause;
    if (!clause || clause.isTypeOnly) return;
    if (clause.name) {
      registerValue(clause.name.text, {
        name: clause.name.text,
        ...(targetFile ? { targetFile } : {}),
      });
    }
    const bindings = clause.namedBindings;
    if (!bindings) return;
    if (ts.isNamespaceImport(bindings)) {
      registerNamespace(bindings.name.text, targetFile);
      return;
    }
    if (ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const imported = element.propertyName?.text ?? element.name.text;
        registerValue(element.name.text, {
          name: imported,
          ...(targetFile ? { targetFile } : {}),
        });
      }
    }
  }

  function calleeBinding(expression: ts.Expression): ValueBinding | null {
    const expr = unwrapExpression(expression);
    if (ts.isIdentifier(expr)) {
      if (TS_CALL_KEYWORDS.has(expr.text)) return null;
      return lookupValue(expr.text) ?? { name: expr.text };
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const name = expr.name.text;
      if (TS_CALL_KEYWORDS.has(name)) return null;
      const resolved = resolvePropertyBinding(expr.expression, name);
      return resolved ?? { name };
    }
    if (ts.isElementAccessExpression(expr)) {
      const name = staticElementName(expr.argumentExpression);
      if (!name || TS_CALL_KEYWORDS.has(name)) return null;
      const resolved = resolvePropertyBinding(expr.expression, name);
      return resolved ?? { name };
    }
    return null;
  }

  function referenceBindings(expression: ts.Expression): ValueBinding[] {
    const expr = unwrapExpression(expression);
    if (ts.isIdentifier(expr)) {
      const binding = lookupValue(expr.text);
      if (binding) return [binding];
      const object = lookupObject(expr.text);
      if (object) return [...object.values()];
      return [];
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      const binding = resolveValueExpression(expr);
      return binding ? [binding] : [];
    }
    if (ts.isObjectLiteralExpression(expr)) {
      const object = collectObjectLiteral(expr);
      return object ? [...object.values()] : [];
    }
    return [];
  }

  function addCallEdge(src: string, target: ValueBinding, line: number): void {
    if (edges.length >= MAX_EDGES_PER_FILE) return;
    edges.push({
      src,
      kind: "calls",
      target: target.name,
      ...(target.targetFile ? { targetFile: target.targetFile } : {}),
      line,
      confidence: "heuristic",
    });
  }

  function recordImport(moduleSpecifier: string, names: string[], line: number): void {
    const targetFile = resolveRelativeSpecifier(filePath, moduleSpecifier);
    edges.push({
      src: filePath,
      kind: "imports",
      target: moduleSpecifier,
      targetFile,
      line,
      confidence: targetFile ? "exact" : "heuristic",
    });
    for (const name of names) {
      edges.push({
        src: filePath,
        kind: "references",
        target: name,
        targetFile,
        line,
        confidence: targetFile ? "exact" : "heuristic",
      });
    }
  }

  function visit(node: ts.Node, current: string | null): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const names: string[] = [];
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) names.push(element.name.text);
      }
      if (node.importClause?.name) names.push(node.importClause.name.text);
      recordImport(node.moduleSpecifier.text, names, lineOf(node.getStart(sourceFile)));
      registerImportBindings(node);
      return;
    }

    if (ts.isExportDeclaration(node)) {
      const line = lineOf(node.getStart(sourceFile));
      const moduleSpecifier =
        node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
          ? node.moduleSpecifier.text
          : null;
      const targetFile = moduleSpecifier
        ? resolveRelativeSpecifier(filePath, moduleSpecifier)
        : null;
      if (moduleSpecifier) {
        recordImport(moduleSpecifier, [], line);
      }
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          if (element.isTypeOnly || node.isTypeOnly) continue;
          const exportedName = element.name.text;
          const originalName = element.propertyName?.text ?? element.name.text;
          if (originalName === "default") continue;
          let target = originalName;
          let exportFile: string | null | undefined = targetFile ?? undefined;
          if (!moduleSpecifier) {
            const binding = lookupValue(originalName);
            if (binding) {
              target = binding.name;
              exportFile = binding.targetFile ?? undefined;
            }
          }
          const edge: ExtractedEdge = {
            src: filePath,
            kind: "exports",
            target,
            alias: exportedName,
            line,
            confidence: exportFile ? "exact" : "heuristic",
          };
          if (exportFile) edge.targetFile = exportFile;
          edges.push(edge);
        }
      }
      return;
    }

    if (ts.isFunctionDeclaration(node) && node.name) {
      const qualified = addSymbol(
        node,
        node.name.text,
        "function",
        null,
        isExportedNode(node)
      );
      registerValue(node.name.text, { name: node.name.text });
      pushScope();
      ts.forEachChild(node, (child) => visit(child, qualified));
      popScope();
      return;
    }

    if (ts.isVariableStatement(node)) {
      const exported = isExportedNode(node);
      for (const declaration of node.declarationList.declarations) {
        const initializer = declaration.initializer;
        if (
          ts.isIdentifier(declaration.name) &&
          initializer &&
          (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        ) {
          const qualified = addSymbol(
            initializer,
            declaration.name.text,
            "function",
            null,
            exported,
            declaration
          );
          registerValue(declaration.name.text, { name: declaration.name.text });
          pushScope();
          ts.forEachChild(initializer, (child) => visit(child, qualified));
          popScope();
        } else if (initializer) {
          visit(initializer, current);
          analyzeVariableDeclaration(declaration);
        }
      }
      return;
    }

    if (ts.isClassDeclaration(node)) {
      const name = node.name?.text ?? "AnonymousClass";
      const qualified = addSymbol(
        node,
        name,
        "class",
        null,
        isExportedNode(node),
        node.name ?? node
      );
      for (const clause of node.heritageClauses ?? []) {
        const kind: CodeEdgeKind =
          clause.token === ts.SyntaxKind.ExtendsKeyword ? "extends" : "implements";
        for (const typeNode of clause.types) {
          edges.push({
            src: qualified,
            kind,
            target: typeNode.expression.getText(sourceFile),
            line: lineOf(typeNode.getStart(sourceFile)),
            confidence: "heuristic",
          });
        }
      }
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
          if (hasPrivateModifier(member)) continue;
          const methodQualified = addSymbol(
            member,
            member.name.text,
            "method",
            name,
            isExportedNode(node),
            member.name
          );
          pushScope();
          ts.forEachChild(member, (child) => visit(child, methodQualified));
          popScope();
        }
      }
      return;
    }

    if (ts.isInterfaceDeclaration(node)) {
      const qualified = addSymbol(
        node,
        node.name.text,
        "interface",
        null,
        isExportedNode(node)
      );
      for (const clause of node.heritageClauses ?? []) {
        for (const typeNode of clause.types) {
          edges.push({
            src: qualified,
            kind: "extends",
            target: typeNode.expression.getText(sourceFile),
            line: lineOf(typeNode.getStart(sourceFile)),
            confidence: "heuristic",
          });
        }
      }
      return;
    }

    if (ts.isTypeAliasDeclaration(node)) {
      addSymbol(node, node.name.text, "type", null, isExportedNode(node));
      return;
    }

    if (ts.isEnumDeclaration(node)) {
      addSymbol(node, node.name.text, "enum", null, isExportedNode(node));
      return;
    }

    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const src = current ?? filePath;
      const target = calleeBinding(node.expression);
      if (target) {
        addCallEdge(src, target, lineOf(node.getStart(sourceFile)));
      }
      const seen = new Set<string>();
      if (target) seen.add(`${target.name}\u0000${target.targetFile ?? ""}`);
      for (const argument of node.arguments ?? []) {
        for (const binding of referenceBindings(argument)) {
          const key = `${binding.name}\u0000${binding.targetFile ?? ""}`;
          if (seen.has(key)) continue;
          seen.add(key);
          addCallEdge(src, binding, lineOf(argument.getStart(sourceFile)));
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, current));
  }

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) registerImportBindings(statement);
  }
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      registerValue(statement.name.text, { name: statement.name.text });
    } else if (ts.isClassDeclaration(statement) && statement.name) {
      registerValue(statement.name.text, { name: statement.name.text });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.initializer &&
          (ts.isArrowFunction(declaration.initializer) ||
            ts.isFunctionExpression(declaration.initializer))
        ) {
          registerValue(declaration.name.text, { name: declaration.name.text });
        }
      }
    }
  }
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      analyzeVariableDeclaration(declaration);
    }
  }

  visit(sourceFile, null);

  return {
    path: normalizePath(filePath),
    language,
    symbols: symbols.slice(0, MAX_SYMBOLS_PER_FILE),
    edges: edges.slice(0, MAX_EDGES_PER_FILE),
  };
}

// ---------------------------------------------------------------------------
// Tier C — heuristic scan for every other language
// ---------------------------------------------------------------------------

const CALL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "sizeof",
  "typeof",
  "new",
  "delete",
  "import",
  "require",
  "function",
  "def",
  "fn",
  "func",
  "class",
  "struct",
  "match",
  "print",
  "println",
  "printf",
  "echo",
]);

interface HeuristicPattern {
  regex: RegExp;
  kind: CodeSymbolKind;
  nameGroup: number;
  parentGroup?: number;
  exported?: boolean;
}

function patternsFor(language: string): HeuristicPattern[] {
  switch (language) {
    case "python":
      return [
        { regex: /^(\s*)class\s+(\w+)/, kind: "class", nameGroup: 2 },
        { regex: /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/, kind: "function", nameGroup: 2 },
        { regex: /^(\s*)([A-Z][A-Z0-9_]{2,})\s*=/, kind: "constant", nameGroup: 2 },
      ];
    case "go":
      return [
        { regex: /^\s*func\s+(?:\([^)]*\)\s*)?(\w+)/, kind: "function", nameGroup: 1 },
        { regex: /^\s*type\s+(\w+)\s+struct\b/, kind: "struct", nameGroup: 1 },
        { regex: /^\s*type\s+(\w+)\s+interface\b/, kind: "interface", nameGroup: 1 },
        { regex: /^\s*type\s+(\w+)\s+/, kind: "type", nameGroup: 1 },
      ];
    case "rust":
      return [
        { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w+)/, kind: "function", nameGroup: 1 },
        { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+(\w+)/, kind: "struct", nameGroup: 1 },
        { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+(\w+)/, kind: "enum", nameGroup: 1 },
        { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+(\w+)/, kind: "trait", nameGroup: 1 },
        { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+(\w+)/, kind: "type", nameGroup: 1 },
        { regex: /^\s*impl(?:<[^>]*>)?\s+(?:[\w:]+\s+for\s+)?(\w+)/, kind: "class", nameGroup: 1 },
      ];
    case "java":
    case "kotlin":
    case "scala":
    case "csharp":
    case "swift":
    case "dart":
      return [
        { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+|open\s+|final\s+|abstract\s+)*(?:class|record|object)\s+(\w+)/, kind: "class", nameGroup: 1 },
        { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+)*(?:interface|protocol)\s+(\w+)/, kind: "interface", nameGroup: 1 },
        { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+)*enum(?:\s+class)?\s+(\w+)/, kind: "enum", nameGroup: 1 },
        { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|final\s+|abstract\s+|async\s+|override\s+|suspend\s+|open\s+|external\s+|native\s+|sync\s+|mutating\s+)*[\w<>\[\],.?]+\s+(\w+)\s*\([^;]*\)\s*(?:[:{]|throws|=>)/, kind: "method", nameGroup: 1 },
      ];
    case "c":
    case "cpp":
      return [
        { regex: /^\s*(?:typedef\s+)?(?:class|struct|union)\s+(\w+)/, kind: "struct", nameGroup: 1 },
        { regex: /^\s*enum(?:\s+class)?\s+(\w+)/, kind: "enum", nameGroup: 1 },
        { regex: /^\s*(?:[A-Za-z_][\w:<>,*&\s]*?)\s+(\w+)\s*\([^;]*\)\s*(?:const\s*)?\{/, kind: "function", nameGroup: 1 },
        { regex: /^\s*#define\s+(\w+)/, kind: "macro", nameGroup: 1 },
      ];
    case "ruby":
      return [
        { regex: /^\s*class\s+(\w+(?:::\w+)*)/, kind: "class", nameGroup: 1 },
        { regex: /^\s*module\s+(\w+)/, kind: "module", nameGroup: 1 },
        { regex: /^\s*def\s+(?:self\.)?(\w+[?!=]?)/, kind: "method", nameGroup: 1 },
      ];
    case "php":
      return [
        { regex: /^\s*(?:abstract\s+|final\s+)?class\s+(\w+)/, kind: "class", nameGroup: 1 },
        { regex: /^\s*interface\s+(\w+)/, kind: "interface", nameGroup: 1 },
        { regex: /^\s*(?:public\s+|private\s+|protected\s+|static\s+)*function\s+(\w+)\s*\(/, kind: "function", nameGroup: 1 },
      ];
    case "lua":
      return [
        { regex: /^\s*(?:local\s+)?function\s+([\w.:]+)\s*\(/, kind: "function", nameGroup: 1 },
      ];
    case "shell":
      return [
        { regex: /^\s*(?:function\s+)?(\w+)\s*\(\)\s*\{/, kind: "function", nameGroup: 1 },
      ];
    case "sql":
      return [
        { regex: /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|FUNCTION|PROCEDURE)\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."`]+)/i, kind: "class", nameGroup: 1 },
      ];
    case "elixir":
      return [
        { regex: /^\s*defmodule\s+([\w.]+)/, kind: "module", nameGroup: 1 },
        { regex: /^\s*defp?\s+(\w+[?!]?)/, kind: "function", nameGroup: 1 },
      ];
    default:
      return [
        { regex: /^\s*(?:export\s+)?(?:async\s+)?(?:function|def|fn|func)\s+(\w+)/, kind: "function", nameGroup: 1 },
        { regex: /^\s*(?:export\s+)?(?:class|interface|struct|trait|enum|type)\s+(\w+)/, kind: "class", nameGroup: 1 },
      ];
  }
}

function resolveHeuristicImport(
  filePath: string,
  language: string,
  rawLine: string,
  specifier: string
): string | null {
  if (language === "python") {
    const relative = rawLine.match(/^\s*from\s+(\.+)([\w.]*)\s+import/);
    if (relative) {
      let base = path.posix.dirname(filePath);
      for (let index = 1; index < relative[1].length; index++) {
        base = path.posix.dirname(base);
      }
      const modulePath = relative[2].replace(/\./g, "/");
      return normalizePath(path.posix.join(base, modulePath));
    }
    const absolute = rawLine.match(/^\s*from\s+([\w.]+)\s+import/);
    if (absolute) return absolute[1].replace(/\./g, "/");
    const plain = rawLine.match(/^\s*import\s+([\w.]+)/);
    if (plain) return plain[1].replace(/\./g, "/");
  }
  if (language === "ruby" && /require_relative/.test(rawLine)) {
    return normalizePath(path.posix.join(path.posix.dirname(filePath), specifier));
  }
  return null;
}

const IMPORT_PATTERNS: RegExp[] = [
  /^\s*#include\s+[<"]([^>"]+)[>"]/,
  /^\s*import\s+(?:static\s+)?([\w.]+)(?:\.\*)?;?$/,
  /^\s*from\s+([\w.]+)\s+import\s+/,
  /^\s*import\s+"([^"]+)"/,
  /^\s*use\s+([\w:]+)/,
  /^\s*package\s+([\w.]+);?/,
  /^\s*(?:require|require_relative)\s+['"]([^'"]+)['"]/,
  /^\s*using\s+([\w.]+);/,
];

const CALL_REGEX = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;

export function extractHeuristic(filePath: string, sourceText: string): ExtractedFile {
  const language = detectLanguage(filePath) ?? "unknown";
  const rawLines = sourceText.split(/\r?\n/);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const { qualify } = makeBuilder(filePath);
  const patterns = patternsFor(language);
  // Enclosing symbol for call attribution. Heuristic languages have no AST, so
  // the scope is the last symbol declared at an indentation level shallower than
  // the current line; a line at the same or lower indentation ends it.
  let classScope: string | null = null;
  let classIndent = -1;
  let scopeQualified: string | null = null;
  let scopeIndent = -1;

  for (let index = 0; index < rawLines.length; index++) {
    if (symbols.length >= MAX_SYMBOLS_PER_FILE) break;
    const rawLine = rawLines[index];
    const lineNumber = index + 1;
    if (rawLine.trim().length === 0) continue;

    for (const pattern of IMPORT_PATTERNS) {
      const match = rawLine.match(pattern);
      if (match) {
        edges.push({
          src: filePath,
          kind: "imports",
          target: match[1],
          targetFile: resolveHeuristicImport(filePath, language, rawLine, match[1]),
          line: lineNumber,
          confidence: "heuristic",
        });
        break;
      }
    }

    const indent = rawLine.match(/^\s*/)?.[0].length ?? 0;
    for (const pattern of patterns) {
      const match = rawLine.match(pattern.regex);
      if (!match) continue;
      const name = match[pattern.nameGroup];
      if (!name || CALL_KEYWORDS.has(name)) continue;
      // Method patterns inside a class keep the class as parent.
      let parentName: string | null = null;
      if (pattern.kind === "method" && classScope && indent > classIndent) {
        parentName = classScope;
      }
      const symbol: ExtractedSymbol = {
        name,
        kind: pattern.kind,
        startLine: lineNumber,
        endLine: lineNumber,
        startCol: indent,
        signature: rawLine.trim().slice(0, MAX_SIGNATURE),
        doc: collectDoc(rawLines, lineNumber),
        isExported: !rawLine.trim().startsWith("_") && !/\bprivate\b/.test(rawLine),
        parentName,
      };
      symbol.qualified = qualify(symbol);
      symbols.push(symbol);
      edges.push({
        src: filePath,
        kind: "contains",
        target: symbol.qualified,
        targetFile: filePath,
        line: lineNumber,
        confidence: "heuristic",
      });
      if (pattern.kind === "class" || pattern.kind === "struct" || pattern.kind === "trait" || pattern.kind === "module") {
        classScope = name;
        classIndent = indent;
      }
      scopeQualified = symbol.qualified ?? null;
      scopeIndent = indent;
      break;
    }

    const isDefinitionLine = symbols.some((symbol) => symbol.startLine === lineNumber);
    if (!isDefinitionLine && scopeQualified && indent <= scopeIndent) {
      // A new statement at the declaration's indentation closes the previous
      // function body.
      scopeQualified = null;
      scopeIndent = -1;
    }
    if (!isDefinitionLine) {
      for (const match of rawLine.matchAll(CALL_REGEX)) {
        const name = match[1];
        if (CALL_KEYWORDS.has(name)) continue;
        edges.push({
          src: scopeQualified ?? filePath,
          kind: "calls",
          target: name,
          line: lineNumber,
          confidence: "heuristic",
        });
        if (edges.length >= MAX_EDGES_PER_FILE) break;
      }
    }
    if (edges.length >= MAX_EDGES_PER_FILE) break;
  }

  return {
    path: normalizePath(filePath),
    language,
    symbols: symbols.slice(0, MAX_SYMBOLS_PER_FILE),
    edges: edges.slice(0, MAX_EDGES_PER_FILE),
  };
}

/** Extracts a file with the best available tier. */
export function extractFile(
  filePath: string,
  sourceText: string
): ExtractedFile {
  const language = detectLanguage(filePath);
  let extracted: ExtractedFile;
  switch (language) {
    case "typescript":
    case "javascript":
      extracted = extractTypeScript(filePath, sourceText);
      break;
    case "terraform":
    case "hcl":
      extracted = extractHcl(filePath, sourceText);
      break;
    case "yaml":
      extracted = extractYaml(filePath, sourceText);
      break;
    case "dockerfile":
      extracted = extractDockerfile(filePath, sourceText);
      break;
    case "make":
      extracted = extractMakefile(filePath, sourceText);
      break;
    default:
      extracted = extractHeuristic(filePath, sourceText);
  }
  if (isGeneratedFile(filePath)) {
    // Generated files are indexed (agents still ask about them) but flagged.
    return { ...extracted, language: extracted.language };
  }
  if (isTestFile(filePath)) {
    return { ...extracted, language: extracted.language };
  }
  return extracted;
}
