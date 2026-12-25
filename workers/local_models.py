"""GOD-X text-only worker. Run --install once, then connect through Express."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import urllib.request

ROOT = Path(os.environ.get("GODX_MODEL_DIR", Path.home() / ".godx" / "weights"))
MODELS = {
    "qwen3:0.6b": (
        "Qwen/Qwen3-0.6B-GGUF", "23749fefcc72300e3a2ad315e1317431b06b590a",
        "Qwen3-0.6B-Q8_0.gguf", "9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031"),
    "smollm2:135m": (
        "bartowski/SmolLM2-135M-Instruct-GGUF", "09816acd5d99df7be770d85ea30822623dab342c",
        "SmolLM2-135M-Instruct-Q8_0.gguf", "5a1395716f7913741cc51d98581b9b1228d80987a9f7d3664106742eb06bba83"),
}


def verified(path, expected):
    if not path.is_file():
        return False
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == expected


def install():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    for repo, revision, filename, expected in MODELS.values():
        target = ROOT / filename
        if verified(target, expected):
            continue
        with tempfile.NamedTemporaryFile(dir=ROOT, delete=False) as tmp:
            pending = Path(tmp.name)
        try:
            url = f"https://huggingface.co/{repo}/resolve/{revision}/{filename}"
            with urllib.request.urlopen(url, timeout=90) as response, pending.open("wb") as out:
                while chunk := response.read(1024 * 1024):
                    out.write(chunk)
            if not verified(pending, expected):
                raise ValueError("Weight checksum mismatch")
            pending.replace(target)
        finally:
            pending.unlink(missing_ok=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["--install"]:
        install()
        sys.exit(0)
    from llama_cpp import Llama
    if sys.argv[1:] == ["--list"]:
        print(json.dumps([k for k, (_, _, f, h) in MODELS.items() if verified(ROOT / f, h)]))
        sys.exit(0)
    request = json.load(sys.stdin)
    model = request["model"]
    _, _, name, digest = MODELS[model]
    if not verified(ROOT / name, digest):
        raise ValueError("Missing or corrupt weights")
    llm = Llama(model_path=str(ROOT / name), n_ctx=4096, n_threads=4, verbose=False, chat_format="chatml")
    prompt = request["prompt"]
    if model == "qwen3:0.6b":
        prompt += " /no_think"
    result = llm.create_chat_completion(messages=[{"role": "user", "content": prompt}],
                                        max_tokens=256, temperature=0, seed=42)
    choice = result["choices"][0]
    answer = choice["message"]["content"].split("</think>")[-1].strip()
    if "<think>" in answer or not answer:
        raise ValueError("No final answer within budget")
    print(json.dumps({"answer": answer, "tokens": result["usage"]["completion_tokens"],
                      "truncated": choice["finish_reason"] == "length"}))
