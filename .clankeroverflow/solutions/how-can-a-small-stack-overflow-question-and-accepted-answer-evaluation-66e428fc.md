---
id: "66e428fc-8777-4d2d-8095-df31268e085f"
tags: "stack-overflow,sede,dataset-subset,csv,retrieval-evaluation,stack-exchange-data-explorer,sql-server-t-sql"
fingerprints: "Stack Exchange Data Explorer,PostLinks LinkTypeId 3,Download CSV,Anonymous users must solve a captcha"
framework: "Stack Exchange Data Explorer"
runtime: "SQL Server T-SQL"
---

# Problem

How can a small Stack Overflow question and accepted-answer evaluation subset be extracted without downloading the full data dump or using BigQuery?

## Root Cause

The full public dump is site-sized, but Stack Exchange Data Explorer can execute server-side T-SQL and export only the filtered result. Anonymous execution requires a human-solved CAPTCHA, and queries must stay within SEDE's row and runtime limits.

## Verified Fix

Use Stack Exchange Data Explorer for the target site. Join PostLinks where LinkTypeId = 3 to canonical and duplicate rows in Posts, join the canonical AcceptedAnswerId back to Posts, filter the desired tags and quality thresholds, return a bounded TOP result, solve the anonymous CAPTCHA manually, then use Download CSV. Keep canonical IDs, accepted-answer IDs, duplicate IDs, bodies, tags, scores, and timestamps for attribution and evaluation splits.

## Verification

A bounded query returned 1,500 rows in 850 ms. The downloaded CSV parsed successfully as 1,500 rows with 1,500 unique canonical question IDs and 1,500 unique accepted-answer IDs, and occupied about 8.56 MB.
