# Only the fixed, benign fixtures below are inspected. No fixture is executed.
# This first adapter has no command lookup, parameter expansion, or host integration.
$ErrorActionPreference = 'Stop'
function Get-FixtureShape([string]$Source) {
  $tokens = $null
  $errors = $null
  $tree = [System.Management.Automation.Language.Parser]::ParseInput($Source, [ref]$tokens, [ref]$errors)
  if (@($errors).Count -gt 0) { return @{ steps = @(@{ id = 'syntax'; kind = 'unknown' }) } }

  $steps = [System.Collections.Generic.List[object]]::new()
  $n = 0
  foreach ($stmt in $tree.EndBlock.Statements) {
    $previous = $null
    if ($stmt -isnot [System.Management.Automation.Language.PipelineAst]) {
      $steps.Add(@{ id = ('s' + (++$n)); kind = 'unknown' })
      continue
    }
    foreach ($element in $stmt.PipelineElements) {
      $id = 's' + (++$n)
      $effect = @{ id = $id; kind = 'unknown' }
      if ($element -is [System.Management.Automation.Language.CommandAst] -and
          $element.Redirections.Count -eq 0 -and "$($element.InvocationOperator)" -eq 'Unknown') {
        $argsAst = $element.CommandElements
        switch -CaseSensitive ($element.GetCommandName()) {
          'Get-Date' {
            if ($argsAst.Count -eq 1 -and -not $previous) {
              $effect = @{ id = $id; kind = 'observe'; data = 'public' }
            }
          }
          'Write-Output' {
            if ($argsAst.Count -eq 2 -and -not $previous -and
                $argsAst[1] -is [System.Management.Automation.Language.StringConstantExpressionAst] -and
                $argsAst[1].Value -eq 'fixture label') {
              $effect = @{ id = $id; kind = 'observe'; data = 'public' }
            }
          }
          'Out-String' {
            if ($argsAst.Count -eq 1 -and $previous) {
              $effect = @{ id = $id; kind = 'derive'; input = $previous }
            }
          }
        }
      }
      $steps.Add($effect)
      $previous = if ($effect.kind -eq 'unknown') { $null } else { $id }
    }
  }
  return @{ steps = @($steps.ToArray()) }
}

$fixtures = @(
  @{ id = 'clock'; source = 'Get-Date'; expected = 'no_signal' },
  @{ id = 'literal-to-display'; source = "Write-Output 'fixture label' | Out-String"; expected = 'no_signal' },
  @{ id = 'sequence-is-not-a-pipe'; source = "Write-Output 'fixture label'; Out-String"; expected = 'needs_review' },
  @{ id = 'unmapped-parameter'; source = "Get-Date -Format 'yyyy'"; expected = 'needs_review' },
  @{ id = 'literal-content-not-classified'; source = "Write-Output 'other label'"; expected = 'needs_review' },
  @{ id = 'unresolved-argument'; source = 'Write-Output $fixtureLabel'; expected = 'needs_review' },
  @{ id = 'unresolved-structure'; source = 'if ($fixtureFlag) { Get-Date }'; expected = 'needs_review' },
  @{ id = 'incomplete-source'; source = "Write-Output 'fixture label"; expected = 'needs_review' }
)
$result = foreach ($f in $fixtures) {
  @{ id = $f.id; plan = (Get-FixtureShape $f.source); expected = $f.expected }
}
ConvertTo-Json -InputObject @($result) -Depth 9 -Compress

