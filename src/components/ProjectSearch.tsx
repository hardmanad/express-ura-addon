import React, { useEffect, useId, useState } from "react";
import type { Project, WorkfrontClient } from "../services/workfront";
import { errorMessage } from "../services/http";
import LoadingIndicator from "./LoadingIndicator";

export default function ProjectSearch({ client, value, disabled, onChange }: {
    client: WorkfrontClient;
    value: Project | null;
    disabled: boolean;
    onChange: (project: Project | null) => void;
}) {
    const listId = useId();
    const [query, setQuery] = useState("");
    const [results, setResults] = useState<Project[]>([]);
    const [active, setActive] = useState(0);
    const [open, setOpen] = useState(false);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    useEffect(() => {
        setResults([]);
        setError("");
        setLoading(false);
        if (query.trim().length < 2 || value) return;
        const controller = new AbortController();
        const timer = setTimeout(() => {
            setLoading(true);
            client.searchProjects(query.trim(), controller.signal).then(projects => {
                if (controller.signal.aborted) return;
                setResults(projects);
                setActive(0);
                setLoading(false);
            }).catch(error => {
                if (controller.signal.aborted) return;
                setError(errorMessage(error));
                setLoading(false);
            });
        }, 300);
        return () => { clearTimeout(timer); controller.abort(); };
    }, [client, query, value]);
    const select = (project: Project) => {
        onChange(project);
        setQuery(project.name);
        setOpen(false);
    };
    return <div className="project-search">
        <label htmlFor={`${listId}-input`}>Workfront project</label>
        <input id={`${listId}-input`} role="combobox" aria-autocomplete="list"
            aria-expanded={open && results.length > 0} aria-controls={listId}
            aria-activedescendant={open && results[active] ? `${listId}-${active}` : undefined}
            autoComplete="off" placeholder="Type at least 2 characters" disabled={disabled}
            value={value?.name ?? query} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
            onChange={event => { setQuery(event.target.value); setOpen(true); onChange(null); }}
            onKeyDown={event => {
                if (event.key === "Escape") setOpen(false);
                if ((event.key === "ArrowDown" || event.key === "ArrowUp") && results.length) {
                    event.preventDefault();
                    setOpen(true);
                    setActive(previous => (previous + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
                }
                if (event.key === "Enter" && open && results[active]) {
                    event.preventDefault();
                    select(results[active]);
                }
            }} />
        {open && results.length > 0 && <ul id={listId} role="listbox" aria-label="Matching projects">
            {results.map((project, index) => <li key={project.ID} id={`${listId}-${index}`} role="option"
                aria-selected={active === index} onMouseDown={event => event.preventDefault()}
                onClick={() => select(project)}>
                {project.name}
            </li>)}
        </ul>}
        {loading ? <LoadingIndicator label="Searching projects..." /> : <p className="hint" role="status">{value ? "Files will be attached to this project." :
            query.trim().length >= 2 && !error ? `${results.length === 20 ? "First 20" : results.length} ESM project matches. Refine your search if needed.` :
                "Search by project name. Only projects using ESM storage are available."}</p>}
        {error && <p role="alert" className="error">{error}</p>}
    </div>;
}
