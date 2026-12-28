defmodule KaoiroServer.VisibleText do
  @moduledoc """
  Detects text that shows nothing: only white space, controls, the braille
  blank U+2800 and Unicode's `Default_Ignorable_Code_Point`.

  Only for input. A loader that refuses such a text makes a stored file
  unreadable.
  """

  # Default_Ignorable_Code_Point of Unicode 15.0. PCRE has no name for it.
  @blank ~r/\A[\s\p{Z}\p{Cc}\x{2800}\x{AD}\x{34F}\x{61C}\x{115F}\x{1160}\x{17B4}\x{17B5}\x{180B}-\x{180F}\x{200B}-\x{200F}\x{202A}-\x{202E}\x{2060}-\x{206F}\x{3164}\x{FE00}-\x{FE0F}\x{FEFF}\x{FFA0}\x{FFF0}-\x{FFF8}\x{1BCA0}-\x{1BCA3}\x{1D173}-\x{1D17A}\x{E0000}-\x{E0FFF}]*\z/u

  @spec blank?(String.t()) :: boolean()
  def blank?(text) when is_binary(text), do: String.valid?(text) and Regex.match?(@blank, text)

  @doc "Empties each blank text of a JSON value, so its rules refuse it like a missing one."
  def empty_blanks(value) when is_binary(value), do: if(blank?(value), do: "", else: value)
  def empty_blanks(value) when is_list(value), do: Enum.map(value, &empty_blanks/1)

  def empty_blanks(value) when is_map(value),
    do: Map.new(value, fn {k, v} -> {k, empty_blanks(v)} end)

  def empty_blanks(value), do: value
end
