const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const manifest = require("../config/llm-backends.json");

const bash = process.platform === "win32"
  ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe")
  : "/bin/bash";
const options = { skip: !fs.existsSync(bash) && "Needs Bash" };
const libs = ["libcudart.so.12", "libcublas.so.12", "libcublasLt.so.12"];

// Run the real launch/setup scripts in a disposable install. Neither a GPU
// nor a network connection is required. Use a synthetic release for fixtures.
function fixture(t, release = "b99999") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uls cuda-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const file = (...parts) => path.join(root, ...parts);
  const write = (name, contents) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), contents, { mode: 0o755 });
  };
  for (const name of ["setup-llama.sh", "update-llama.sh", "ensure-llama-cuda.sh", "extract_tar.py"]) {
    write("scripts/setup/" + name, fs.readFileSync(path.join(__dirname, "../setup", name), "utf8"));
  }
  const cuda = "app/llm-backend/linux/cuda/";
  for (const kind of ["cuda", "vulkan", "cpu", "sycl", "rocm"]) {
    const dir = "app/llm-backend/linux/" + kind;
    write(dir + "/llama-server", "#!/bin/bash\nexit 0\n");
    write(dir + "/.llama-release", release + "\n");
  }
  write(cuda + "libggml-cuda.so", "plugin");
  write("mock/uname", '#!/bin/bash\nif [[ $1 == -s ]]; then echo Linux; else echo x86_64; fi\n');
  write("mock/nvidia-smi", "#!/bin/bash\nexit 0\n");
  write("mock/ldd", `#!/bin/bash
    for lib in ${libs.join(" ")}; do
      if [[ -s "$(dirname "$1")/$lib" || "$SYSTEM_RUNTIME" == yes ]]; then
        echo "$lib => /usr/lib/$lib (0x1234)"
      else
        echo "$lib => not found"
      fi
    done
    echo "libcuda.so.1 => not found"
  `);
  for (const lib of libs) write("fixture/runtime/" + lib, "library");
  write("fixture/backend/llama-server", "#!/bin/bash\nexit 0\n");
  write("fixture/backend/libggml-cuda.so", "new plugin");
  write("mock/curl", `#!/bin/bash
    echo "$*" >> downloads
    contents=backend
    if [[ "$*" == *"/cudart-llama-"* ]]; then contents=runtime; fi
    while [[ $# -gt 0 && "$1" != -o ]]; do shift; done
    tar -czf "$2" -C fixture "$contents"
  `);
  function run(script, extra = {}) {
    const result = spawnSync(bash, ["-c", 'export PATH="$PWD/mock:/usr/bin:/bin"; exec bash "$1"',
      "fixture", "scripts/setup/" + script + ".sh"], {
      cwd: root, encoding: "utf8", env: { ...process.env, LLAMA_RELEASE: release, ...extra },
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout + result.stderr;
  }
  return { file, cuda, run, downloads: () => fs.existsSync(file("downloads")) ? fs.readFileSync(file("downloads"), "utf8").trim().split("\n") : [] };
}

test("fresh Linux CUDA setup installs the plugin and matching runtime side by side", options, t => {
  const { file, cuda, run, downloads } = fixture(t);
  for (const name of ["llama-server", ".llama-release", "libggml-cuda.so"]) fs.unlinkSync(file(cuda, name));
  run("setup-llama");
  assert.equal(downloads().length, 2);
  assert.ok(downloads()[0].includes(manifest.linux.cuda.replace("{release}", "b99999")));
  assert.equal(fs.readFileSync(file(cuda, "libggml-cuda.so"), "utf8"), "new plugin");
  assert.equal(fs.readFileSync(file(cuda, ".llama-release"), "utf8").trim(), "b99999");
  for (const lib of libs) assert.equal(fs.readFileSync(file(cuda, lib), "utf8"), "library");
});

test("Linux launcher repairs the matching release once and preserves the installed server", options, t => {
  const { file, cuda, run, downloads } = fixture(t);
  run("update-llama");
  for (const lib of libs) assert.equal(fs.readFileSync(file(cuda, lib), "utf8"), "library");
  assert.equal(fs.readFileSync(file(cuda, "libggml-cuda.so"), "utf8"), "plugin");
  run("update-llama");
  assert.equal(downloads().length, 1);
  assert.ok(downloads()[0].includes(manifest.linux.cudaRuntime.replace("{release}", "b99999")));
});

test("Linux setup reuses system CUDA libraries and only repairs missing runtime dependencies", options, t => {
  const { run, downloads } = fixture(t);
  run("setup-llama", { SYSTEM_RUNTIME: "yes" });
  assert.equal(downloads().length, 0);
  run("setup-llama");
  assert.equal(downloads().length, 1);
});

test("incomplete CUDA runtime leaves installed files intact and startup can continue", options, t => {
  const { file, cuda, run } = fixture(t);
  fs.writeFileSync(file(cuda, libs[0]), "existing");
  fs.unlinkSync(file("fixture/runtime", libs[2]));
  assert.match(run("update-llama"), /Missing libcublasLt/);
  assert.equal(fs.readFileSync(file(cuda, libs[0]), "utf8"), "existing");
  assert.ok(!fs.existsSync(file(cuda, libs[1])));
  assert.ok(!fs.readdirSync(file(cuda)).some(name => name.startsWith(".cudart.")));
});

test("invalid checksum prevents installing the pinned b13415 CUDA runtime", options, t => {
  const { file, cuda, run } = fixture(t, "b13415");
  assert.match(run("update-llama"), /CUDA runtime repair failed/);
  for (const lib of libs) assert.ok(!fs.existsSync(file(cuda, lib)));
});
