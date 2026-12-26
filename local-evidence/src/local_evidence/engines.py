"""Real model wrappers. Imported only after offline mode is enforced.

Every load is `local_files_only=True`, `use_safetensors=True` (pickle weights
are refused even if present) and `trust_remote_code=False`, from the pinned
directory `setup` wrote. Nothing here can download.
"""

from . import bounds as _bounds
from . import models as _models


def check_labels(id2label, expected):
    """id -> label, lower-cased, which must equal the manifest's list IN ORDER.

    Comparing sets would accept a config.json whose ids were swapped, and
    every entailment would then be reported as a contradiction.
    """
    got = {int(k): str(v).lower() for k, v in id2label.items()}
    if [got.get(i) for i in range(len(expected))] != list(expected) or len(got) != len(expected):
        raise RuntimeError(f"NLI model labels {got} do not match the manifest order {list(expected)}")
    return got


class TokenizerAdapter:
    """The two things the windowing code needs from a fast tokenizer."""

    def __init__(self, tok):
        self.tok = tok

    def offsets(self, text):
        enc = self.tok(text, add_special_tokens=False, return_offsets_mapping=True, truncation=False)
        return [tuple(o) for o in enc["offset_mapping"]]

    def count(self, text):
        return len(self.tok(text, add_special_tokens=False, truncation=False)["input_ids"])


def _load(path, cls_name):
    import os

    import torch
    import transformers

    torch.set_num_threads(_bounds.thread_count(os.environ, os.cpu_count()))
    tok = transformers.AutoTokenizer.from_pretrained(str(path), local_files_only=True, trust_remote_code=False)
    cls = getattr(transformers, cls_name)
    model = cls.from_pretrained(str(path), local_files_only=True, use_safetensors=True, trust_remote_code=False)
    model.eval()
    return torch, tok, model


def _max_tokens(tok, model, entry):
    return min(entry["max_tokens"], getattr(model.config, "max_position_embeddings", entry["max_tokens"]))


class Embedder:
    special_tokens = 2

    def __init__(self, path, entry):
        self.torch, self.tok, self.model = _load(path, "AutoModel")
        self.max_tokens = _max_tokens(self.tok, self.model, entry)
        self.query_prefix = entry.get("query_prefix", "")
        self.tokenizer = TokenizerAdapter(self.tok)

    def embed(self, texts, is_query=False):
        torch = self.torch
        if is_query:
            texts = [self.query_prefix + t for t in texts]
        enc = self.tok(texts, padding=True, truncation=True, max_length=self.max_tokens, return_tensors="pt")
        with torch.inference_mode():
            cls = self.model(**enc).last_hidden_state[:, 0]
            return torch.nn.functional.normalize(cls, p=2, dim=1)

    def similarities(self, qv, pv):
        torch = self.torch
        return (torch.stack(list(qv)) @ torch.stack(list(pv)).T).tolist()


class Reranker:
    special_tokens = 3

    def __init__(self, path, entry):
        self.torch, self.tok, self.model = _load(path, "AutoModelForSequenceClassification")
        self.max_tokens = _max_tokens(self.tok, self.model, entry)
        self.tokenizer = TokenizerAdapter(self.tok)

    def score(self, pairs):
        q, p = zip(*pairs)
        enc = self.tok(list(q), list(p), padding=True, truncation="longest_first", max_length=self.max_tokens, return_tensors="pt")
        with self.torch.inference_mode():
            return self.model(**enc).logits[:, 0].tolist()


class Nli:
    special_tokens = 3
    window_slack = 8  # re-tokenising a window's text can shift a boundary token or two

    def __init__(self, path, entry):
        self.torch, self.tok, self.model = _load(path, "AutoModelForSequenceClassification")
        self.max_tokens = _max_tokens(self.tok, self.model, entry)
        self.tokenizer = TokenizerAdapter(self.tok)
        self.id2label = check_labels(self.model.config.id2label, entry["labels"])

    def predict(self, pairs):
        claims, passages = zip(*pairs)
        # Premise first: the model was trained as (premise, hypothesis).
        enc = self.tok(
            list(passages), list(claims), padding=True, truncation="only_first",
            max_length=self.max_tokens, return_tensors="pt",
        )
        with self.torch.inference_mode():
            probs = self.torch.softmax(self.model(**enc).logits, dim=-1).tolist()
        return [{self.id2label[i]: p for i, p in enumerate(row)} for row in probs]


def load_retrieval(home):
    manifest = _models.load_manifest()
    dirs = _models.require(home, manifest, ["embedder", "reranker"])
    return Embedder(dirs["embedder"], manifest["models"]["embedder"]), Reranker(dirs["reranker"], manifest["models"]["reranker"])


def load_nli(home):
    manifest = _models.load_manifest()
    dirs = _models.require(home, manifest, ["nli", "reranker"])
    return Nli(dirs["nli"], manifest["models"]["nli"]), Reranker(dirs["reranker"], manifest["models"]["reranker"])
