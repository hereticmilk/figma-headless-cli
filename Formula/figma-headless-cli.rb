# frozen_string_literal: true
# Copyright (c) 2026 Artur Tretühin

# Homebrew formula of figma-headless-cli. The published copy is in the tap hereticmilk/homebrew-tap.
# It installs the npm tarball with the Homebrew node. url and sha256 come from `npm run formula` (scripts/formula.ts:
# the npm pack tarball of this tree); `npm run release:check` fails when they do not match. After `npm publish`, check
# them against the registry tarball: `node scripts/formula.ts --check --tarball <npm pack figma-headless-cli@<version>>`.
class FigmaHeadlessCli < Formula
  desc "Drive Figma in headless Chrome from a CLI, a local HTTP daemon or an MCP server"
  homepage "https://www.npmjs.com/package/figma-headless-cli"
  url "https://registry.npmjs.org/figma-headless-cli/-/figma-headless-cli-0.1.2.tgz"
  sha256 "76fc607f5b305758c3fda7dd6e1cf877096ed611b730602c5d17e8a7d8aadd6e"
  license "Apache-2.0"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")
  end

  def caveats
    <<~EOS
      figma-headless-cli needs an installed Google Chrome.
      Log in once: figma-headless-cli auth login
      Config (work files, write targets): ~/.config/figma-headless-cli/config.json
      It automates the Figma web app with your signed-in session. It is not affiliated with or endorsed by Figma.
    EOS
  end

  test do
    assert_match "auth.status", shell_output("#{bin}/figma-headless-cli help")
    ENV["HOME"] = testpath
    ENV["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "1"
    assert_match "DAEMON_UNAVAILABLE", shell_output("#{bin}/figma-headless-cli auth status", 1)
  end
end
