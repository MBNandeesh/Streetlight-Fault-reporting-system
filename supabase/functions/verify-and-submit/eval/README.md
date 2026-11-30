# Live model evaluation

The unit tests are mocked: they prove the server's decision rule, not that Gemini
recognises photographs. This folder is how you check the model itself.

`run-eval.mjs` sends each image to Gemini with the **same prompt and schema** the
Edge Function uses (`../lib/prompt.ts`) and applies the **same acceptance rule**
(`../lib/verdict.ts`), then prints a per-image table and the four metrics.

## Prepare the set

```
eval/images/outdoor_streetlight/*.jpg   at least 10 genuine streetlight photos
eval/images/indoor_light/*.jpg          at least 10 indoor lights
eval/images/unrelated/*.jpg             at least 10 unrelated images
```

Guidance for a set that actually finds problems:

- Mix day and night streetlight photos, near and far, lamp on and off.
- Indoor set: ceiling lights, tube lights, bulbs, desk lamps, lit and unlit.
- Unrelated set: people, animals, vehicles and car headlights, scenery, a road
  with no streetlight, screenshots, documents, and at least two dark or blurry
  frames of nothing.
- Use photographs you are allowed to use; do not commit personal images.
- The three files already here are AI-generated examples (one per category) so
  the tool runs out of the box. They are **not** evidence of real-world accuracy.

## Run it

Set the key in your own terminal (never in the repo, never in chat):

```bash
export GEMINI_API_KEY='…'
node supabase/functions/verify-and-submit/eval/run-eval.mjs
```

Optional: `GEMINI_MODEL`, `VERIFY_ACCEPT_CONFIDENCE`, `EVAL_IMAGES` (a different
image root).

The script exits non-zero if any image is misclassified, so it can gate a change.

## Record the result

Paste the printed table into your review notes. It has one row per image:

| Image | Actual category | AI prediction | Accepted/rejected | Correct? |
| --- | --- | --- | --- | --- |

And the summary:

| Metric | Meaning | Value |
| --- | --- | --- |
| False acceptance rate | unrelated / indoor images accepted | |
| False rejection rate | genuine streetlights rejected | |
| Precision | accepted images that are genuine | |
| Recall | genuine streetlights that were accepted | |

## Tuning

`VERIFY_ACCEPT_CONFIDENCE` (default 0.7) is the only knob. Raise it if unrelated
images are still accepted; lower it if genuine streetlights are refused. Re-run
this set after every change and keep the table — an unmeasured threshold change
is a guess.

The model's `confidence` is self-reported and not calibrated, so the threshold is
a business rule, not a probability. Coverage of a small set is not proof of
accuracy on the open internet; treat the numbers as a regression check.
