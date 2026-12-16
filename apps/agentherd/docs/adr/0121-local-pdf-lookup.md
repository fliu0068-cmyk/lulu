# ADR 0121. Look up text in a dropped PDF locally

- Status: Accepted
- Date: 2026-12-16
- Extends [ADR 0082](0082-task-dots-and-files-dropped-on-the-pet.md)

## Context

A dropped file normally supplies a path to the Herder. For literal lookup the owner needs a page number and text that can be checked directly.

## Decision

The desktop Host handles the explicit /查PDF command with one attached PDF. Use the locally installed Poppler pdftotext executable at a known location with a timeout and bounded output. Split the extracted text at page breaks before normalizing whitespace. Keep the command and its excerpts in the pet's local response path. Never retry it as a task or model prompt.

## Limits

Poppler is an optional system dependency. Pages are counted from the first physical page. Scans may require OCR. This lookup provides excerpts and does not interpret diagrams or answer arbitrary questions.
