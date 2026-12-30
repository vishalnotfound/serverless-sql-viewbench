--
-- PostgreSQL database dump
--
SET standard_conforming_strings = on;

CREATE TABLE public.people (
    id integer NOT NULL,
    key text NOT NULL,
    note character varying(80)
);

COPY public.people (id, key, note) FROM stdin;
1	ann	it's; "fine"
2	bob	\N
3	C:\\dir	line\nbreak\tand tab
4		-- not a comment
\.


COPY public.empty_table (id) FROM stdin;
\.

CREATE TABLE "public"."files" (id integer, path text, note text);
INSERT INTO "public"."files" VALUES (1, 'C:\', 'plain backslash');
INSERT INTO "public"."files" VALUES (2, E'tab\there, it\'s', 'after');

ALTER TABLE ONLY public.people
    ADD CONSTRAINT people_pkey PRIMARY KEY (id); -- it's done
