import { createHash } from "node:crypto";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";

const k_repository = "BraveHeart-QwQ/MarkdownFormatter";
const k_assetName = "markdown-formatter.vsix";
const k_checkIntervalMs = 6 * 60 * 60 * 1000;
const k_versionPattern = /^(\d+)\.(\d+)\.(\d+)$/;

interface Release {
    tag_name: string;
    assets: Array<{ name: string; state: string; digest: string | null }>;
}

function isNewerVersion(candidate: string, installed: string): boolean {
    const next = k_versionPattern.exec(candidate);
    const current = k_versionPattern.exec(installed);
    if (!next || !current) return false;
    for (let i = 1; i <= 3; i++) {
        const difference = Number(next[i]) - Number(current[i]);
        if (difference !== 0) return difference > 0;
    }
    return false;
}

/** 下载 GitHub Release 中匹配版本的 VSIX，校验后交给 VS Code 安装 */
async function installLatestVersion(installed: string): Promise<string | undefined> {
    const response = await fetch(`https://api.github.com/repos/${k_repository}/releases/latest`, {
        headers: { Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`Could not check GitHub Releases (HTTP ${response.status})`);

    const release = await response.json() as Release;
    const tag = /^vscode-v(\d+\.\d+\.\d+)$/.exec(release.tag_name);
    if (!tag || !isNewerVersion(tag[1], installed)) return undefined;
    const asset = release.assets.find(asset => asset.name === k_assetName && asset.state === "uploaded");
    if (!asset?.digest || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
        throw new Error(`Missing VSIX or SHA-256 digest for ${tag[0]}`);
    }

    const download = await fetch(`https://github.com/${k_repository}/releases/download/${tag[0]}/${k_assetName}`, {
        signal: AbortSignal.timeout(60_000),
    });
    if (!download.ok) throw new Error(`Could not download the VSIX (HTTP ${download.status})`);
    const vsix = Buffer.from(await download.arrayBuffer());
    if (`sha256:${createHash("sha256").update(vsix).digest("hex")}` !== asset.digest) {
        throw new Error(`VSIX SHA-256 mismatch for ${tag[0]}`);
    }
    if (!vscode.workspace.getConfiguration("markdownFormatter").get<boolean>("autoUpdate")) return undefined;

    const directory = await mkdtemp(join(tmpdir(), "markdown-formatter-"));
    const file = join(directory, k_assetName);
    try {
        await writeFile(file, vsix);
        await vscode.commands.executeCommand("workbench.extensions.installExtension", vscode.Uri.file(file));
    } finally {
        await rm(file, { force: true });
        await rmdir(directory);
    }
    return tag[1];
}

/** 打开 VS Code 后检查更新，窗口长期开启时定时重试 */
export function startAutoUpdate(context: vscode.ExtensionContext): void {
    if (context.extensionMode !== vscode.ExtensionMode.Production || vscode.env.remoteName) return;

    let installed = context.extension.packageJSON.version as string;
    const check = async () => {
        if (!vscode.workspace.getConfiguration("markdownFormatter").get<boolean>("autoUpdate")) return;
        const version = await installLatestVersion(installed);
        if (!version) return;
        installed = version;
        const action = await vscode.window.showInformationMessage(
            `Markdown Formatter ${version} was installed. Reload to use it.`,
            "Reload Window",
        );
        if (action === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow");
    };
    const runCheck = () => { void check().catch(error => console.warn("Markdown Formatter update failed", error)); };
    runCheck();
    const timer = setInterval(runCheck, k_checkIntervalMs);
    context.subscriptions.push({ dispose: () => clearInterval(timer) });
}
