import { useForm } from "@tanstack/react-form";
import { z } from "zod";

export const pluginForms = Object.freeze({ useForm, z });
export type StashPluginForms = typeof pluginForms;
