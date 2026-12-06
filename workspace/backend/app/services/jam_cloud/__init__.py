"""Jam cloud copies (hosted layer, openagents-release only).

A jam's agent can be a **cloud copy**: instead of the owner's own agent
connecting from their computer, a copy built from an approved **pack**
(instructions, knowledge, files, skills) runs at a cloud provider whenever
someone asks, paid from that person's credits.

    models.py    tables (created at start; not part of the alembic chain)
    storage.py   the bucket for packs and each jam's saved files; signed links
    packs.py     builds a pack archive from what the owner approved
    provider.py  the cloud provider (Acenta): start a run, cancel, credits
    copies.py    the copy's life: create, pack, readiness, runs, callbacks

Design: knowledge base, "OpenAgents Jam: cloud copies (design)".
"""
