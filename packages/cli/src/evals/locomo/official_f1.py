"""Score with the LoCoMo authors' own evaluation.py (pinned, not redistributed).

usage: official_f1.py <path to evaluation.py>
stdin: [{"category": int, "answer": str, "prediction": str}], stdout: [float]
"""

import contextlib
import importlib.util
import json
import sys
import types

# evaluation.py imports bert_score at the top but only its unused BERT metric calls it.
stub = types.ModuleType("bert_score")
stub.score = None
sys.modules["bert_score"] = stub

spec = importlib.util.spec_from_file_location("locomo_evaluation", sys.argv[1])
evaluation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evaluation)

with contextlib.redirect_stdout(sys.stderr):
    scores, _, _ = evaluation.eval_question_answering(json.load(sys.stdin), "prediction")
json.dump([round(float(score), 3) for score in scores], sys.stdout)
